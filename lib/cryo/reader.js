// @ts-check
'use strict';

const path = require('node:path');
const {SQLite} = require('xcraft-core-book');
const xLog = require('xcraft-core-log')('cryo');
const {
  QueryBuilder,
  FromQuery,
  FinalQuery,
} = require('xcraft-core-pickaxe/lib/query-builder.js');
const {Readable} = require('node:stream');

function escape(value) {
  if (typeof value === 'string') {
    return `'${value.replace(/'/g, "''")}'`;
  }
  return value;
}

function sqlPath(path) {
  return `json_extract(action, '$.payload.state.' || ${escape(path)})`;
}

function toAlias(dbName) {
  return dbName.replace(/\W/g, '_');
}

class Attach {
  /** @type {WeakMap<object, Map<string, number>>} */
  #attached = new WeakMap();

  has(handle, name) {
    return this.#attached.get(handle)?.has(name) ?? false;
  }

  in(handle, name) {
    let attached = this.#attached.get(handle);
    if (!attached) {
      attached = new Map();
      this.#attached.set(handle, attached);
    }
    const counter = attached.get(name) ?? 0;
    attached.set(name, counter + 1);
  }

  out(handle, name) {
    const attached = this.#attached.get(handle);
    if (!attached) {
      return false;
    }
    const counter = attached?.get(name);
    if (!counter) {
      return false;
    }
    attached.set(name, counter - 1);
    return counter - 1 === 0;
  }

  drop(handle, name) {
    this.#attached.get(handle)?.delete(name);
  }
}

class CryoReader extends SQLite {
  #quest;
  /**
   * @typedef {import('piscina').Piscina} Piscina
   * @type {Piscina|null}
   */
  #piscina = null;

  static #attach = new Attach();

  constructor(location, db, getHandle, quest) {
    super(location);

    this.#quest = quest;
    this._queries = {};
    this._dbName = db;
    this._getHandle = getHandle;

    this._queries.getGoblinState = `
      SELECT json_extract(action, '$.payload.state') as action
      FROM actions
      WHERE goblin = $goblin
        AND type = $type
      ORDER BY rowid DESC
      LIMIT 1;
    `;

    this._queries.getGoblinIds = `
      SELECT distinct(substr(goblin, instr(goblin,'-') + 1)) AS goblinId
      FROM actions
      WHERE goblin GLOB $goblin
        AND type = $type
      ORDER BY rowid DESC
    `;

    this._queries.getLastGoblinIds = `
      SELECT substr(goblin, instr(goblin,'-') + 1) AS goblinId
      FROM lastPersistedActions
      WHERE goblin GLOB $goblin
      ORDER BY rowid DESC
    `;

    this._queries.hasPersistedGoblin = `
      SELECT 'true' as exist
      FROM actions
      WHERE goblin = $goblin
        AND type = 'persist'
      LIMIT 1
    `;

    this._queries.isPublished = `
      SELECT 'true' as exist
      FROM lastPersistedActions
      WHERE goblin = $goblin
      LIMIT 1
    `;

    this._queries.unstagedActions = `
      SELECT count(*) AS count
      FROM actions
      WHERE goblin = $goblin
        AND type != 'persist'
	      AND commitId IS NULL
      ORDER BY rowid DESC
    `;

    this._queries.attach = `ATTACH $attachPath as $name;`;
    this._queries.detach = `DETACH $name;`;
  }

  set quest(quest) {
    this.#quest = quest;
  }

  get quest() {
    return this.#quest;
  }

  get #pool() {
    if (!this.#piscina) {
      const {Piscina} = require('piscina');
      this.#piscina = new Piscina({
        filename: path.join(__dirname, './workers/sql.js'),
        idleTimeout: 30000,
        minThreads: 1,
      });
    }
    return this.#piscina;
  }

  _open(dbName) {
    const res = super.open(dbName, '', this._queries);
    if (!res) {
      xLog.warn('something wrong happens with SQLite');
    }
    return res;
  }

  #isAttachedInSQLite(handle, alias) {
    try {
      return handle.pragma('database_list').some((row) => row.name === alias);
    } catch {
      return false;
    }
  }

  #detachDB(handle, alias) {
    let done = false;
    return () => {
      if (done) {
        return;
      }
      done = true;
      this._detachDB(handle, alias);
    };
  }

  getAttachPath() {
    return this._path(this._dbName);
  }

  attachReader(reader) {
    if (reader._dbName === this._dbName) {
      return () => null;
    }
    if (!this.tryToUse()) {
      return () => null;
    }
    if (!this._open(this._dbName)) {
      return () => null;
    }
    if (!reader.tryToUse()) {
      return () => null;
    }
    /* See attachDB */
    const roPath = `file:${reader.getAttachPath()}?mode=ro`;
    return this._attachDB(toAlias(reader._dbName), roPath);
  }

  attachDB(dbName, alias) {
    if (!this.tryToUse()) {
      return () => null;
    }
    if (!this._open(this._dbName)) {
      return () => null;
    }
    /* Read-only here is possible only because the environement is using
     * SQLITE_USE_URI = '1' before loading better-sqlite3.
     * See xcraft-core-book
     */
    const roPath = `file:${this._path(dbName)}?mode=ro`;
    return this._attachDB(toAlias(alias), roPath);
  }

  _attachDB(alias, attachPath) {
    const handle = this._db[this._dbName];
    if (CryoReader.#attach.has(handle, alias)) {
      CryoReader.#attach.in(handle, alias);
      return this.#detachDB(handle, alias);
    }
    try {
      const isAttached = this.#isAttachedInSQLite(handle, alias);
      if (isAttached) {
        xLog.warn(`database '${alias}' was already attached, adopting it`);
      } else {
        this.stmts(this._dbName).attach.run({attachPath, name: alias});
        xLog.info(`database '${alias}' attached to '${this._dbName}'`);
      }
      CryoReader.#attach.in(handle, alias);
      return this.#detachDB(handle, alias);
    } catch (err) {
      xLog.err(err);
      return () => null;
    }
  }

  _detachDB(handle, alias) {
    if (!CryoReader.#attach.out(handle, alias)) {
      return;
    }

    if (this._db[this._dbName] === handle) {
      try {
        this.stmts(this._dbName).detach.run({name: alias});
        xLog.info(`db '${alias}' detached from '${this._dbName}'`);
      } catch (err) {
        xLog.err(err);
        return;
      }
    }
    CryoReader.#attach.drop(handle, alias);
  }

  *iterateQuery(sql) {
    if (!this.tryToUse()) {
      return null;
    }

    if (!this._open(this._dbName)) {
      return;
    }
    const statement = this.prepare(this._dbName, sql);
    for (const res of statement.iterate()) {
      yield res;
    }
  }

  getGoblinState(goblinId, type = 'persist') {
    if (!this.tryToUse()) {
      return null;
    }

    if (!this._open(this._dbName)) {
      return;
    }
    let goblin;
    if (goblinId.indexOf('@') === -1) {
      goblin = goblinId;
    } else {
      goblin = `${goblinId.split('@', 1)[0]}-${goblinId}`;
    }
    const result = this.stmts(this._dbName).getGoblinState.get({
      goblin,
      type,
    });
    if (!result) {
      return null;
    }
    if (!result.action) {
      return null;
    }
    return JSON.parse(result.action);
  }

  *getGoblinIds(goblinType, options) {
    if (!this.tryToUse()) {
      return [];
    }

    if (!this._open(this._dbName)) {
      return [];
    }

    let stmt;
    const bind = {goblin: `${goblinType}-*`};
    const last = options?.last || false;

    if (last) {
      stmt = this.stmts(this._dbName).getLastGoblinIds;
    } else {
      stmt = this.stmts(this._dbName).getGoblinIds;
      bind.type = options?.type || 'persist';
    }

    for (const {goblinId} of stmt.iterate(bind)) {
      yield goblinId;
    }
  }

  /**
   * @template {AnyObjectShape} T
   * @param {string} goblinType
   * @param {T} shape
   * @param {boolean} [noAttach] Do not attach databases
   * @returns {FromQuery<[GetShape<T>]>}
   */
  queryArchetype(goblinType, shape, noAttach = false) {
    if (!this.tryToUse()) {
      throw new Error('SQLite not usable');
    }

    if (!this._open(this._dbName)) {
      throw new Error('SQLite not opened');
    }

    let cnt = 0;
    const builder = new QueryBuilder({
      database: this._db[this._dbName],
      getTableSchema: (name, shape) => {
        const {getActorRipleyDB} = require('../index.js');
        const {LastPersistedActionShape} = require('./shapes.js');
        const db = getActorRipleyDB(name);
        const dbAlias = toAlias(db);
        const isJoinedDb = db !== this._dbName;
        if (isJoinedDb && !noAttach) {
          this.#quest.defer(this.attachDB(db, dbAlias));
        }
        const schema = QueryBuilder.TableSchema({
          db: isJoinedDb ? dbAlias : undefined,
          dbId: db,
          table: 'lastPersistedActions',
          alias: cnt > 0 ? `_${name}${cnt}` : undefined,
          shape: shape,
          baseShape: LastPersistedActionShape(shape),
          scope: (row) => row.field('action').get('payload').get('state'),
          scopeCondition: (row, $) =>
            row.field('goblin').glob($.unsafeSql(`'${name}-*'`)),
        });
        ++cnt;
        return schema;
      },
    });
    return builder.from(goblinType, shape);
  }

  /**
   * Run a query on a worker thread and retrieve a stream of rows.
   *
   * The query argument must be the a FinalQuery pickaxe query. The third
   * argument of queryArchetype must be true in order to prevent useless
   * attach/detach since it will be handled by the worker.
   * @example
   * const query = reader.queryArchetype('foo', FooShape, true).select(...);
   * const {stream} = await cmsReader.queryWorkerStream(query);
   * const results = [];
   * // multiple rows by iterate
   * for await (const rows of stream) {
   *   results.push(...rows);
   * }
   * @param {FinalQuery} query
   * @returns {Promise<{stream: Readable, routingKey: string}>}
   */
  async queryWorkerStream(query) {
    const {getRoutingKey} = require('xcraft-core-host');
    const {port1, port2} = new MessageChannel();
    this.#pool.run(
      {
        port: port2,
        location: this.getLocation(),
        query: query.json(),
      },
      {name: 'exec', transferList: [port2]}
    );

    const {MessagePortReadable} = require('xcraft-core-cryo/lib/streamPort.js');
    const source = new MessagePortReadable(port1);
    const mapRow = query.getMapRow();

    async function* transform(source) {
      for await (const chunk of source) {
        const rows = JSON.parse(chunk);
        yield rows.map(mapRow);
      }
    }

    const stream = Readable.from(transform(source));
    return {stream, routingKey: getRoutingKey()};
  }

  queryEmbeddings(vectors) {
    if (!this.tryToUse()) {
      throw new Error('SQLite not usable');
    }

    if (!this._open(this._dbName)) {
      throw new Error('SQLite not opened');
    }

    const {EmbeddingsShape} = require('./shapes.js');
    const queryBuilder = new QueryBuilder(this._db[this._dbName])
      .from('embeddings', EmbeddingsShape)
      .fields(['scope', 'locale', 'documentId', 'chunkId', 'chunk', 'distance'])
      .where((row) => row.field('embedding').match(new Float32Array(vectors)));
    return queryBuilder;
  }

  pickAction(id, properties) {
    if (!this.tryToUse()) {
      return null;
    }

    if (!this._open(this._dbName)) {
      return null;
    }

    const goblin = `${id.split('@', 1)[0]}-${id}`;

    const select = properties
      .map((path) => `${sqlPath(path)} as ${escape(path)}`)
      .join(',');

    const values = [goblin];
    const query = `
      SELECT ${select}
      FROM actions
      WHERE goblin = ?
      ORDER BY rowid DESC
      LIMIT 1
    `;

    const stmt = this.prepare(this._dbName, query);
    const result = stmt.get(values);
    if (!result) {
      return null;
    }

    for (const col of Object.keys(result)) {
      if (typeof result[col] !== 'string') {
        continue;
      }
      try {
        result[col] = JSON.parse(result[col]);
      } catch {
        /* ... */
      }
    }
    return result;
  }

  isPersisted(goblinId) {
    if (!this.tryToUse()) {
      return false;
    }

    if (!this._open(this._dbName)) {
      return false;
    }

    let goblin;
    if (goblinId.indexOf('@') === -1) {
      goblin = goblinId;
    } else {
      goblin = `${goblinId.split('@', 1)[0]}-${goblinId}`;
    }

    const result = this.stmts(this._dbName).hasPersistedGoblin.get({
      goblin,
    });
    return result?.exist ? true : false;
  }

  isPublished(goblinId) {
    if (!this.tryToUse()) {
      return false;
    }

    if (!this._open(this._dbName)) {
      return false;
    }

    let goblin;
    if (goblinId.indexOf('@') === -1) {
      goblin = goblinId;
    } else {
      goblin = `${goblinId.split('@', 1)[0]}-${goblinId}`;
    }

    const result = this.stmts(this._dbName).isPublished.get({
      goblin,
    });
    return result?.exist ? true : false;
  }

  commitStatus(goblinId) {
    if (!this.tryToUse()) {
      return false;
    }

    if (!this._open(this._dbName)) {
      return false;
    }

    let goblin;
    if (goblinId.indexOf('@') === -1) {
      goblin = goblinId;
    } else {
      goblin = `${goblinId.split('@', 1)[0]}-${goblinId}`;
    }

    const result = this.stmts(this._dbName).hasPersistedGoblin.get({
      goblin,
    });
    if (!result?.exist) {
      return 'none';
    }

    const {count} = this.stmts(this._dbName).unstagedActions.get({goblin});
    return count > 0 ? 'staged' : 'commited';
  }

  normalizeFileName(fileName) {
    const forbiddenChars = /[<>:"/\\|?*]/g;
    const reservedNames = /^(con|aux|prn|nul|com[1-9]|lpt[1-9])$/i;

    const normalizedFileName = fileName.replace(forbiddenChars, '_');

    if (normalizedFileName.match(reservedNames)) {
      return '_' + normalizedFileName;
    }

    return normalizedFileName;
  }
}

module.exports = CryoReader;
