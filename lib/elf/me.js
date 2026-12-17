'use strict';

const {v4: uuidV4} = require('uuid');
const utils = require('./utils.js');
const cryoManager = require('../cryo/manager.js');
const goblinConfig = require('xcraft-core-etc')().load('xcraft-core-goblin');
const {logicTraps} = require('./traps.js');
const {isAsync} = require('xcraft-core-utils/lib/js.js');

/**
 * Elf wrapper for quest.me
 */
class Me {
  /** @type {import("../quest.js")} */ #quest;
  #sync;

  static reserved = [
    '$create',
    'dispatch',
    'do',
    'emit',
    'go',
    'kill',
    'killFeed',
    'quest',
    'log',
    'logic',
    '_me',
    'newQuestFeed',
    'on',
    'persist',
    'state',
    'user',
    'winDesktopId',
  ];

  constructor(quest) {
    this.#quest = quest;

    const _me = Object.assign({}, quest.me);
    Me.reserved.forEach((key) => delete _me[key]);
    Object.assign(this, _me, quest.elf);

    if (goblinConfig.actionsSync?.enable && this?._ripley?.persist) {
      this.#sync = require('../sync/index.js')();
    }

    /* Replace properties by getter / setter */
    const props = utils.getProperties(quest.elf);
    props.forEach((prop) => {
      delete this[prop];

      /* Special wrapping in order to return the appropriate
       * goblin's state from this.state in the quests.
       */
      if (prop === 'state') {
        Object.defineProperty(this, prop, {
          get() {
            const state = quest.goblin.getState();
            quest.elf.state = quest.elf._getProxifiedState;
            quest.elf.state._state = state;
            quest.elf.state.toJS = state.toJS.bind(quest.elf.state._state);
            return quest.elf.state;
          },
        });
        return;
      }

      if (prop === 'logic' && quest.elf.logic) {
        if (!this.logic) {
          this.logic = {_quest: quest};
        }

        utils.getAllFuncs(quest.elf.logic.__proto__, 2).forEach((name) => {
          this.logic[name] = new Proxy(quest.elf.logic[name], logicTraps);
        });
        return;
      }

      /* Specific properties defined for the Elf */
      Object.defineProperty(this, prop, {
        get() {
          return quest.elf[prop];
        },
        set(value) {
          quest.elf[prop] = value;
        },
      });
    });
  }

  get dispatch() {
    return this.#quest.dispatch.bind(this.#quest);
  }

  get do() {
    return this.#quest.do.bind(this.#quest);
  }

  get go() {
    return this.#quest.go.bind(this.#quest);
  }

  get quest() {
    return this.#quest;
  }

  get log() {
    return this.#quest.log;
  }

  get user() {
    return this.#quest.user;
  }

  get desktop() {
    const quest = this.#quest;
    return {
      id: this.winDesktopId(),
      emit: async (topic, data) =>
        quest.evt.send(`greathall::<${await this.winDesktopId()}-event>`, {
          topic,
          data,
        }),
    };
  }

  get cryo() {
    const quest = this.#quest;
    return {
      getState: async (...args) => await cryoManager.getState(quest, ...args),
      getIds: async (...args) => await cryoManager.getIds(quest, ...args),
      getDistinctScopes: async (...args) =>
        await cryoManager.getDistinctScopes(quest, ...args),
      reader: async (...args) => await cryoManager.reader(quest, ...args),
      search: async (...args) => await cryoManager.search(quest, ...args),
      search2: async (...args) => await cryoManager.search2(quest, ...args),
      searchDistance: async (...args) =>
        await cryoManager.searchDistance(quest, ...args),
      searchDistance2: async (...args) =>
        await cryoManager.searchDistance2(quest, ...args),
      searchRaw: async function* (...args) {
        yield* await cryoManager.searchRaw(quest, ...args);
      },
      pickAction: async (...args) =>
        await cryoManager.pickAction(quest, ...args),
      isPersisted: async (...args) =>
        await cryoManager.isPersisted(quest, ...args),
      isPublished: async (...args) =>
        await cryoManager.isPublished(quest, ...args),
      sync: (db) => this.#sync.sync(db),
      listenTo: async (actorType, callback) => {
        const cryoAPI = quest.getAPI('cryo');
        const triggerId = `${this.id}.<${this.id}-${actorType}-listenTo>`;
        const triggerArgs = {
          actorType,
          onInsertTopic: triggerId + '-inserted',
          onUpdateTopic: triggerId + '-updated',
          onDeleteTopic: triggerId + '-deleted',
        };

        quest.goblin.defer(
          quest.sub.local(
            `*::${triggerId}-*`,
            async (_, {msg}) =>
              await callback(
                msg.topic,
                typeof msg?.data === 'string'
                  ? msg.data.split('-').slice(1).join('-')
                  : null
              )
          )
        );
        quest.goblin.defer(
          async () => await cryoAPI.unregisterLastActionTriggers(triggerArgs)
        );
        await cryoAPI.registerLastActionTriggers(triggerArgs);

        quest.evt.full(triggerId + '-updated');
      },
    };
  }

  get persist() {
    return async (...args) => {
      if (!this?._ripley?.persist) {
        throw new Error(`"persist" cannot be used without Archetype logic`);
      }
      await this.#quest.me.persist(...args);

      if (goblinConfig.actionsSync?.enable) {
        this.#sync.sync(this._ripley.persist.db);
      }
    };
  }

  get on() {
    const quest = this.#quest;
    return (eventName, listener, fromActorId = null) => {
      if (/[<>]|::/.test(eventName)) {
        throw new Error('eventName: characters <, > and :: are reserved');
      }
      eventName = `*::${fromActorId || '*'}.<${eventName}>`;
      quest.goblin.defer(
        quest.sub.local(
          eventName,
          isAsync
            ? async (_, {msg}) => await listener(msg?.data)
            : (_, {msg}) => listener / msg?.data
        )
      );
      return this;
    };
  }

  emit(eventName, data, actorId = null) {
    if (/[<>]|::/.test(eventName)) {
      throw new Error('eventName: characters <, > and :: are reserved');
    }
    eventName = `${actorId || this.id}.<${eventName}>`;
    this.#quest.evt.full(eventName, data);
  }

  async newQuestFeed(prefix) {
    if (`${this.id}.create` === this.#quest.calledFrom) {
      throw new Error('newQuestFeed cannot be called from a create quest');
    }
    const feedId = Me.createFeed(prefix);
    this.#quest.defer(async () => await this.killFeed(feedId));
    /* if is not singleton */
    if (this.#quest.goblin.goblinName !== this.id) {
      await this.create(this.id, feedId);
    }
    return feedId;
  }

  async killFeed(feedId, xcraftRPC = false) {
    const payload = {
      feed: feedId,
    };
    if (xcraftRPC) {
      payload._xcraftRPC = true;
    }
    return await this.#quest.warehouse.unsubscribe(payload);
  }

  async kill(ids, parents, feed, xcraftRPC = false) {
    const payload = {
      ids,
      parents,
      feed,
    };
    if (xcraftRPC) {
      payload._xcraftRPC = true;
    }
    return await this.#quest._kill.call(this.#quest, payload);
  }

  async winDesktopId() {
    const WM = require('xcraft-core-host/lib/wm.js').instance;
    const desktopIds = new Set(
      [
        this.#quest.msg.data?.desktopId /* Provided by the quest call */,
        this.#quest.goblin.feed /*         Provided by the actor      */,
      ].filter((desktopId) => !!desktopId)
    );

    /* Look at local windows */
    for (const desktopId of desktopIds) {
      const windowId = WM.getWindowIdFromDesktopId(desktopId);
      if (windowId) {
        return desktopId;
      }
    }

    /* Fallback on the warehouse (maybe the "window" is remote) */
    const labs = await this.#quest.warehouse.query({
      type: ['laboratory', 'carnotzet'],
      view: ['feed'],
    });
    const feeds = labs.reduce((feeds, {feed}) => feeds.add(feed), new Set());

    /* Check if a desktopId matches with one lab */
    for (const desktopId of desktopIds) {
      if (feeds.has(desktopId)) {
        return desktopId;
      }
    }

    throw new Error(
      `No window available, winDesktopId cannot be used here\n→ desktopIds: ${[
        ...desktopIds,
      ].join(', ')}`
    );
  }

  static createFeed(prefix) {
    if (prefix) {
      return `system@${prefix}@${uuidV4()}`;
    }
    return `system@${uuidV4()}`;
  }
}

module.exports = Me;
