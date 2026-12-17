# 📘 xcraft-core-goblin

> Goblins are small, green (or yellow-green) creatures with pointy features and high intelligence (though often little common sense). Goblins speak Goblin, Orcish, and Common. Goblins know myriad languages in order to trade with as many races as possible.

## Aperçu

Le module `xcraft-core-goblin` est le cœur du framework Xcraft. Il fournit une API pour composer des microservices appelés « acteurs », basés sur un store Redux et un état immutable. Deux modèles d'acteurs coexistent :

- **Goblin** (legacy) : acteurs sans classe, définis par des quêtes (fonctions ou générateurs) et des reducers Redux.
- **Elf** (moderne) : acteurs sous forme de classes proxifiées. Les quêtes sont des méthodes de classe et l'état est décrit par des shapes typées.

Le module gère aussi :

- la persistance et la synchronisation distribuée des états via Ripley et [xcraft-core-cryo] ;
- la sécurité (Guild Enforcer) ;
- un cache d'instances avec TTL et classement par usage ;
- des constructeurs d'applications, de files d'attente et de workers.

Une documentation présentant les acteurs Elf pas à pas est disponible sur le site Xcraft : https://xcraft.ch/elves/

## Sommaire

- [Structure du module](#structure-du-module)
- [Fonctionnement global](#fonctionnement-global)
- [Exemples d'utilisation](#exemples-dutilisation)
- [Interactions avec d'autres modules](#interactions-avec-dautres-modules)
- [Configuration avancée](#configuration-avancée)
- [Détails des sources](#détails-des-sources)
- [Licence](#licence)

## Structure du module

- **Goblin** (`lib/index.js`) : classe principale, registre des quêtes, des instances et des configurations.
- **Elf** (`lib/elf/`) : acteurs modernes avec proxies, états typés, wrapper `Me` et runner de tests.
- **Quest** (`lib/quest.js`) : contexte d'exécution fourni à chaque quête.
- **Scheduler** (`lib/scheduler.js`, `lib/scheduler-queue.js`) : ordonnancement des quêtes.
- **Guild Enforcer** (`lib/guildEnforcer.js`, `lib/capsAndSkills.js`, `lib/shield/db.js`) : contrôle d'accès par capacités, rangs et compétences.
- **Ripley** (`lib/ripley.js`, `lib/ripley/cryo.js`, `lib/ripleySync.js`) : persistance des actions et synchronisation client/serveur.
- **Sync** (`lib/sync/`) : synchronisation incrémentale et bootstrap entre nœuds.
- **Cryo** (`lib/cryo/`) : lecture, recherche (plein texte, vectorielle) et requêtes typées sur les bases SQLite.
- **Cache** (`lib/cache/`) : acteur `goblin-cache` pour le TTL et l'éviction des instances.
- **Builders** (`lib/appBuilder.js`, `lib/queueBuilder.js`, `lib/workerBuilder.js`) : applications, files d'attente et workers.
- **Points d'entrée** : `goblin.js`, `goblin-cache.js`, `goblin-orc.js` et `goblin-registry.js` exposent leurs commandes sur le bus via `xcraftCommands`.

## Fonctionnement global

### Architecture des acteurs

1. **Acteurs Goblin** : les quêtes sont enregistrées avec `Goblin.registerQuest`, puis l'état initial et les reducers sont déclarés avec `Goblin.configure`. Une quête appelle `quest.do()` pour déclencher le reducer de même nom.
2. **Acteurs Elf** : une classe héritant de `Elf` (instanciable) ou `Elf.Alone` (singleton) est associée à une classe de logique (`Elf.Archetype` si l'état est persisté, sinon `Elf.Spirit`). `Elf.configure` convertit les méthodes de la classe en quêtes et celles de la logique en reducers.

Chaque instance possède un store Redux à deux branches :

- `logic` : état métier (Shredder immutable) ;
- `ellen` : état interne de persistance Ripley.

### Cycle de vie des acteurs

- **Singleton** : instancié au chargement du module, puis `boot` et/ou `init` (appelées une seule fois), quêtes, et `dispose` à l'arrêt.
- **Instanciable** : `create` (constructeur), quêtes, `delete` (destructeur, optionnel), puis libération.

Les noms de quêtes `init` et `boot` sont réservés aux singletons : la création d'un acteur instanciable qui les déclare échoue.

#### Création

1. La commande `<acteur>.create` est interceptée par `Goblin`. L'identifiant doit avoir la forme `type@uid`.
2. L'instance est enregistrée, puis rattachée à ses parents et à son feed (`warehouse.attach-to-parents`).
3. La quête `create` est planifiée avec priorité. Les autres quêtes de l'instance attendent la fin de la création.
4. L'état est publié dans le warehouse, puis l'événement `finished` est envoyé à tous les appelants en attente.
5. En cas d'erreur ou d'annulation, la branche est supprimée du warehouse.

Un second `create` sur le même identifiant (re-create) n'exécute pas la quête. Si la première création est encore en cours, il attend sa fin.

#### Particularité des Elves persistés

Avant le code de `create` (ou `init`) défini par l'acteur, `Elf.$create` tente de charger l'état depuis Cryo :

- **Un état existe** : il est restauré et **le corps de la quête `create` n'est pas exécuté**. Les clés ajoutées depuis au shape reçoivent leur valeur par défaut, et les actions en attente (staged) sont annulées (`cryo.revert`) au chargement puis à la destruction.
- **Aucun état** : le corps de la quête est exécuté normalement.
- **Création par Ripley** (`system@ripley`) : un état initial est posé avant le rejeu des actions.

Il ne faut donc pas placer dans `create` un traitement qui doit avoir lieu à chaque instanciation d'un acteur déjà persisté.

#### Destruction

Lorsque le warehouse publie `warehouse.released` (plus aucun parent), le service `goblin` appelle `<acteur>.delete`. La quête attend les traitements en cours, puis compare la génération reçue à celle de l'instance :

- génération égale : l'instance est détruite ;
- génération plus ancienne ou absente : la demande est ignorée ;
- génération plus récente : une erreur est levée.

La méthode `dispose` n'est pas une quête. Elle ferme les handles de bas niveau (timers, sockets, etc.). Elle doit rester synchrone et ne pas utiliser le bus.

### Ordonnancement des quêtes

Le scheduler choisit un mode pour chaque quête avec l'équation `S = BD + AD + AB + AC` :

- A : la quête est `create` ;
- B : l'acteur est en cours de création ;
- C : l'appelant est dans un `create` ;
- D : l'acteur s'appelle lui-même.

| Mode       | Cas            | Traitement                    |
| ---------- | -------------- | ----------------------------- |
| `create`   | `S` est vrai   | File `immediate`, prioritaire |
| `parallel` | Cas général    | Exécution concurrente         |
| `delete`   | Quête `delete` | Attend les quêtes en cours    |

La file `SchedulerQueue` propose aussi un mode `serie` (protégé par un mutex), mais le scheduler actuel ne l'attribue à aucune quête.

### Gestion d'état

L'état est géré par [xcraft-core-shredder]. Pour les Elves, des proxies traduisent les manipulations JavaScript (`state.foo = 1`, `state.list.push(x)`, `delete state.obj.key`, `for..of`) en opérations immutables. Les shapes sont définies avec [xcraft-core-stones] et `Elf.Sculpt(Shape)` produit la classe d'état typée. La clé `private` de l'état n'est pas publiée dans le warehouse.

### Sécurité (Guild Enforcer)

Chaque quête est protégée par un « shield » dont les compétences sont déclarées avec `Goblin.skills`. À chaque appel, l'acteur cible **et** l'utilisateur identifié par `msg.context._goblinUser` doivent posséder les capacités requises.

Un utilisateur sans identité devient invité (`guest`). Un utilisateur enrôlé par JWT reçoit un rang selon les claims (`enroleByClaims`, avec `aud` en repli). Si aucun claim ne correspond, l'enrôlement échoue.

Les politiques sont lues dans le fichier désigné par `policiesPath` (configuration de [xcraft-core-bus]). Sans ce fichier, `defaultPolicyLevel` s'applique :

- `0` : tout est autorisé pour `system` et `guest` ;
- `1` : les invités n'ont aucun droit ; les rangs `system` et `authentified` ont tous les droits.

### Persistance et synchronisation (Ripley)

Avec `enableCryo`, un middleware Redux enregistre dans Cryo les actions des acteurs `Archetype`. La synchronisation échange ensuite ces actions entre clients et serveur :

```
Client                                   Serveur
  ├─ ripleyPersistFromZero (reprise) ───────►│
  ├─ _ripleyPrepareSync (commitId « zéro »)  │
  ├─ ripleyServer(actions, commitIds) ──────►│
  │                                          ├─ instancie les acteurs, rejoue $4ellen
  │                                          ├─ détermine les persists manquants
  │◄── persisted + newCommitId + stream ─────┤
  ├─ RipleyWriter (persists du stream, par lots)
  ├─ _ripleyApplyPersisted (actions envoyées)
  └─ updateActionsAfterSync (zéro → commitId serveur)
```

- Les actions envoyées sont marquées avec le `commitId` « zéro » (`00000000-0000-0000-0000-000000000000`), remplacé après succès. Cela évite les doublons après une interruption.
- Le découpage en lots d'environ 20 actions ne sépare jamais un même `commitId`.
- Le serveur refuse toute base absente de la liste des bases synchronisables.
- Au démarrage, `HordesSync` vérifie chaque base (`ripleyCheckBeforeSync`). Il lance un bootstrap complet si la base est vide, corrompue, inconnue du serveur ou en retard de plus de `bootstrapLimit`.

Deux options distinctes entrent en jeu. `actionsSync.isServer` détermine les quêtes de synchronisation enregistrées. Lorsque `actionsSync.enable` est faux, le nœud attribue lui-même les `commitId` (comportement serveur).

### Checkpoints

Côté serveur, lorsque le numéro de ligne d'un persist est un multiple de `actionsSync.checkpointMod`, un acteur de checkpoint (`<nom>@main`, nom dérivé de la base) est créé sur `system@ripley` et sa méthode `upsert()` est appelée. L'acteur est conservé. Une erreur est journalisée sans interrompre la persistance.

### Insertion directe dans Cryo

`insertOrCreate` et `insertOrReplace` écrivent un état sans passer par la quête `create`, sous un mutex par identifiant.

| Situation                     | `insertOrCreate`       | `insertOrReplace`               |
| ----------------------------- | ---------------------- | ------------------------------- |
| Ni instance ni état persisté  | Insère, `undefined`    | Insère, `undefined`             |
| État persisté, pas d'instance | Crée et retourne l'API | Remplace, `undefined`           |
| Acteur déjà instancié         | Retourne l'API         | Remplace et publie, `undefined` |

### Écoute réactive de Cryo

`this.cryo.listenTo(actorType, callback)` pose des triggers sur les derniers persists d'un type d'acteur. Le callback reçoit le topic (`-inserted`, `-updated` ou `-deleted`) et l'identifiant concerné, ou `null` pour l'événement initial.

### Gestion des erreurs

- Une erreur dans une quête produit un événement `.error` (`code`, `message`, `stack`), un log pour Overwatch et, si un desktop est disponible, une notification.
- `SILENT_HILL` désigne une erreur bénigne (parent disparu, `delete` d'un acteur absent) : elle est seulement signalée en avertissement.
- `ShieldedError` est levée lorsqu'un shield bloque un appel.
- `_goblinNoThrow` transforme l'appel d'un acteur non créé en résultat non bloquant.
- En synchronisation, un lot en échec subit un rollback et les actions « zéro » sont remises en attente si le serveur échoue.
- `CMD_NOT_AVAILABLE` (serveur injoignable) fait ignorer le bootstrap ou la vérification.
- `SQLITE_CORRUPT` déclenche un nouveau bootstrap de la base.

### Performances et limites

| Mécanisme                                   | Valeur            |
| ------------------------------------------- | ----------------- |
| Regroupement des demandes de sync           | 500 ms (debounce) |
| Délai avant de signaler « synchronisation » | 1 s               |
| Taille visée d'un lot Ripley                | 20 actions        |
| Lag entraînant l'abandon des commandes      | 30 s              |
| Lag maximal toléré pendant le bootstrap     | 4 min             |
| Avertissement de deadlock dans `$4ellen`    | 5 s               |
| Limite par défaut des recherches            | 100 résultats     |

Pour les grandes requêtes, `queryWorkerStream` exécute la lecture dans un worker et retourne les lignes en flux.

## Exemples d'utilisation

### Acteur Elf persisté

```javascript
const {Elf} = require('xcraft-core-goblin');
const {id} = require('xcraft-core-goblin/lib/types.js');
const {string, number} = require('xcraft-core-stones');

class CounterShape {
  id = id('counter');
  label = string;
  value = number;
}

class CounterState extends Elf.Sculpt(CounterShape) {}

class CounterLogic extends Elf.Archetype {
  static db = 'myapp';
  state = new CounterState();

  create(id, label, value) {
    const {state} = this;
    state.id = id;
    state.label = label;
    state.value = value;
  }

  setValue(value) {
    const {state} = this;
    state.value = value;
  }
}

class Counter extends Elf {
  logic = Elf.getLogic(CounterLogic);
  state = new CounterState();

  async create(id, desktopId, label, value) {
    this.logic.create(id, label, value);
    await this.persist();
    return this;
  }

  async setValue(value) {
    this.logic.setValue(value);
    await this.persist();
  }

  delete() {}
}

module.exports = {
  Counter,
  CounterLogic,
  xcraftCommands: Elf.birth(Counter, CounterLogic),
};
```

### Utilisation depuis un autre acteur Elf

```javascript
const feedId = await this.newQuestFeed();
const counter = await new Counter(this).create(
  Elf.newId('counter'),
  feedId,
  'Visites',
  42
);
await counter.setValue(84);
this.log.info(counter.state.value); // 84
```

L'accès à `state` lit l'état local à cet instant. Il n'est pas disponible après un `create` distant (RPC ou tribes).

Pour initialiser une donnée sans écraser un acteur existant :

```javascript
const counterId = Elf.id('counter@visits');
const instance = await new Counter(this).insertOrCreate(counterId, feedId, {
  id: counterId,
  label: 'Visites',
  value: 0,
});
if (instance) {
  await instance.setValue(1);
}
```

### Singleton et événements

```javascript
class Monitor extends Elf.Alone {
  async init(desktopId) {
    // Événements d'un acteur précis (hôte local)
    this.on(
      'something-done',
      async (data) => this.log.info(JSON.stringify(data)),
      'producer@main'
    );

    // Changements persistés d'un type d'acteur
    await this.cryo.listenTo('counter', async (topic, actorId) => {
      this.log.info(`${topic} : ${actorId}`);
    });
  }
}

exports.xcraftCommands = Elf.birth(Monitor);

// Une seule fois, au démarrage
await new Monitor(this).init(desktopId);
```

Côté émetteur, `this.emit('something-done', {when: Date.now()})` publie l'événement au nom de l'acteur.

### Requête typée sur Cryo

```javascript
const reader = await this.cryo.reader('myapp');
const rows = reader
  .queryArchetype('counter', CounterShape)
  .select(['id', 'label'])
  .where((counter) => counter.get('value').gt(10))
  .all();
```

### Tests

```javascript
const {expect} = require('chai');
const {Elf} = require('xcraft-core-goblin/lib/test.js');
const {Counter, CounterLogic} = require('./counter.js');

// Logique seule
const logic = Elf.trial(CounterLogic);
logic.create('counter@test', 'test', 42);
expect(logic.state.value).to.be.equal(42);

// Intégration avec un serveur Xcraft
describe('counter', function () {
  let runner;
  this.beforeAll(() => {
    runner = new Elf.Runner();
    runner.init();
  });
  this.afterAll(() => runner.dispose());

  it('crée un acteur', async function () {
    await runner.it(async function () {
      const xBus = require('xcraft-core-bus');
      await xBus.loadModule(this.quest.resp, ['counter.js'], __dirname, {});

      const feedId = await this.newQuestFeed();
      const counter = await new Counter(this).create(
        Elf.newId('counter'),
        feedId,
        'test',
        1
      );
      expect(counter.state.value).to.be.equal(1);
    });
  });
});
```

### Acteur Goblin (legacy)

```javascript
const Goblin = require('xcraft-core-goblin');

const logicState = {id: null, total: 0};
const logicHandlers = {
  create: (state, action) => state.set('id', action.get('id')),
  increment: (state) => state.set('total', state.get('total') + 1),
};

Goblin.registerQuest('tally', 'create', function* (quest) {
  quest.do();
  return quest.goblin.id;
});
Goblin.registerQuest('tally', 'increment', function (quest) {
  quest.do();
});
Goblin.registerQuest('tally', 'delete', function (quest) {});

exports.xcraftCommands = () =>
  Goblin.configure('tally', logicState, logicHandlers);
```

Appel depuis une autre quête, avec le système quest :

```javascript
const tallyId = `tally@${quest.uuidV4()}`;
const tally = yield quest.create('tally', {
  id: tallyId,
  desktopId: quest.getDesktop(),
});
yield tally.increment();
```

### File d'attente avec workers

```javascript
// Les paramètres de workQuest correspondent aux clés du job
Goblin.buildQueueWorker('my-queue', {
  workQuest: async function (quest, filePath) {
    return {processed: filePath};
  },
});

// Le message écouté doit contenir desktopId (et jobId pour être notifié)
Goblin.buildQueue('my-queue', {
  sub: '*::some-service.<job-available>',
  queueSize: 50,
});
```

### Construction d'une application

```javascript
module.exports = Goblin.buildApplication('my-app', {
  icon: '🚀',
  quests: {
    boot: function* (quest) {
      // Exécutée après workshop.init
    },
  },
});
```

## Interactions avec d'autres modules

- **[xcraft-core-bus]** : routage des commandes et événements, chargement des modules.
- **[xcraft-core-busclient]** : création des réponses (`resp`) utilisées par les quêtes.
- **[xcraft-core-cryo]** : persistance des actions, synchronisation, triggers, index et checkpoints.
- **[xcraft-core-book]** : classe `SQLite` de base.
- **[xcraft-core-pickaxe]** : requêtes typées de `queryArchetype`.
- **[xcraft-core-shredder]** : structures immutables.
- **[xcraft-core-stones]** : shapes et validation.
- **[xcraft-core-horde]** : nœuds distribués et état de la connexion.
- **[xcraft-core-host]** : informations d'application, tribes, routing key et fenêtres.
- **[xcraft-core-etc]** : chargement des configurations.
- **[xcraft-core-utils]** : réflexion, mutex, `JobQueue`, `RankedCache`.
- **[xcraft-core-log]** : journalisation.
- **[goblin-warehouse]** : parents, feeds et publication des états.
- **[goblin-workshop]** : `quest.createEntity` et `buildApplication`.
- **[goblin-laboratory]** : laboratoires et desktops utilisés par `winDesktopId`.

## Configuration avancée

| Option                       | Description                             | Type      | Valeur par défaut |
| ---------------------------- | --------------------------------------- | --------- | ----------------- |
| `enableCryo`                 | Stockage des actions via Cryo           | `boolean` | `false`           |
| `actionsSync.enable`         | Synchronisation des actions             | `boolean` | `false`           |
| `actionsSync.isServer`       | Agit comme serveur de synchronisation   | `boolean` | `false`           |
| `actionsSync.excludeDB`      | Bases exclues de la synchronisation     | `array`   | `[]`              |
| `actionsSync.checkpointMod`  | Fréquence des checkpoints (en persists) | `number`  | `1000`            |
| `actionsSync.bootstrapLimit` | Seuil imposant un bootstrap complet     | `number`  | `20000`           |
| `enableGuildEnforcerCache`   | Cache SQLite des utilisateurs           | `boolean` | `false`           |

L'argument `--disable-actions-sync` désactive la synchronisation et enregistre ce choix dans la configuration d'exécution.

### Variables d'environnement

| Variable                 | Description                             | Exemple          | Valeur par défaut |
| ------------------------ | --------------------------------------- | ---------------- | ----------------- |
| `GOBLIN_ENFORCER_LOOSE`  | Ne gèle pas l'objet du Guild Enforcer   | `1`              | `undefined`       |
| `NODE_ENV`               | `development` vérifie les noms réservés | `development`    | `undefined`       |
| `GOBLIN_RUNNER_SHUTDOWN` | `no` laisse le serveur de test actif    | `no`             | `undefined`       |
| `GOBLIN_CHECKTYPE`       | Valide l'état rechargé avec le shape    | `1`              | `undefined`       |
| `XCRAFT_ROOT`            | Racine ; définie par `lib/test.js`      | `/tmp/app-test`  | `undefined`       |
| `GOBLINS_APP`            | Application ; définie par `lib/test.js` | `my-app@default` | `undefined`       |

## Détails des sources

### `goblin.js`, `goblin-cache.js`, `goblin-orc.js`

Exposent respectivement les commandes de `lib/service.js`, `lib/cache/cache.js` et `lib/goblin-orc.js`.

### `goblin-registry.js`

Expose `<routingKey>.getState` (paramètre `goblinId`), qui retourne l'état d'un acteur local créé, sinon `null`. `quest.getState` s'en sert pour interroger une autre tribe.

### `lib/index.js`

Classe `Goblin` : registres, store Redux, quêtes spéciales, intégration Ripley et middleware de sécurité.

#### État et modèle de données

Outre le store (`logic`, `ellen`), chaque instance dispose de données de session volatiles (`setX`, `getX`, `delX`). La propriété `feed` y est conservée sous `desktopId`.

#### Méthodes publiques

- **`configure(goblinName, logicState, logicHandlers, goblinConfig)`** — Configure un type et retourne `{handlers, rc}`. Le rôle par défaut est `system`. Attention : si `goblinConfig` contient déjà un `role`, tout l'objet est remplacé par `{role: 'system'}`.
- **`registerQuest(goblinName, questName, quest, options)`** — Enregistre une quête ; `options.skills` liste les compétences.
- **`registerQuests(goblinName, quests, options, safe=false)`** — Enregistrement par lot.
- **`registerSafeQuest(goblinName, questName, questFunc, options)`** — Encadre la quête par `sysCreate`/`sysKill`.
- **`create(goblinName, uniqueIdentifier, generation)`**, **`createSingle(goblinName)`**, **`release(goblinName, goblinId)`** — Cycle de vie. `createSingle` ne crée que `goblin` sur les tribes secondaires.
- **`buildApplication`**, **`buildQueue`**, **`buildQueueWorker`** — Constructeurs.
- **`getActorRipleyRules(actorId, actionType)`**, **`getActorRipleyDB(actorId)`**, **`getActorClass(actorId)`** — Introspection d'un type.
- **`getAllRipleyDB()`** — Bases synchronisables, hors exclusions.
- **`getAllRipleyActors(db)`** — Types persistés. Avec `db`, la version actuelle lève une erreur si un type configuré n'a pas de règles Ripley.
- **`getGoblinsRegistry()`**, **`getSessionsRegistry()`**, **`getParams(goblinName, questName)`**, **`getQuests(goblinName)`**, **`getRC(goblinName)`** — Accès aux registres.
- **`getSystemDesktop(desktopId)`**, **`getGoblinName(goblinId)`**, **`extractGoblinName(goblinId)`**, **`nextGen()`** — Identifiants.
- **`identifyUser(msg)`**, **`setUser(context, userId)`**, **`enroleUser(instance, tokenData)`**, **`deroleUser(instance, tokenData)`**, **`registerUser(userInfos)`** — Utilisateurs.
- **`buildGuestFootprint(clientServiceId, windowId)`**, **`buildRemoteGuestFootprint(ctx)`** — Empreintes d'invités.
- **`waitForHordesSync(quest)`** — Attend la synchronisation ; retourne `false` si le boot échoue.
- **`createAction(type, payload, meta, error)`**, **`dispose()`** — Utilitaires globaux.

Les instances exposent notamment `isCreating()`, `isCreated()`, `isDeleting()`, `isRunning(questName)`, `defer(action)` et `upsert(quest, payload)`, qui ne publie que si l'état a changé. Le module exporte aussi `Elf`, `SmartId`, `Shredder`, `ShieldedError` et `skills` (par exemple `Goblin.skills.OPEN_DESKTOP`).

### `lib/quest.js`

Contexte des quêtes : `goblin`, `elf`, `user`, `me`, `sys`, `warehouse`, `log`, `msg`, `resp`, `uuidV4`, `questName`, `calledFrom`.

#### Méthodes publiques

- **`create(namespace, args)`**, **`createFor(goblinName, goblinId, namespace, args)`** — Créent un acteur et retournent son API ; `desktopId` est requis dans `args`.
- **`createNew(namespace, args)`**, **`createView(namespace, args, view)`**, **`createPlugin(namespace, args)`**, **`createEntity(id, properties, view)`** — Variantes (UUID, vue filtrée, plugin, entité).
- **`createCache(goblinId)`** — Crée le service de cache si nécessaire.
- **`cmd(cmd, args)`** — Envoie une commande.
- **`evt(topic, payload)`** — Préfixe par l'identifiant de l'acteur. `evt.send` préfixe par son type (sauf si le topic contient `::`) ; `evt.full` n'ajoute rien.
- **`sub(topic, handler)`** — Abonnement, avec les variantes `local`, `wait`, `localWait`, `callAndWait`, `localCallAndWait`.
- **`do(payload)`**, **`doSync(action)`**, **`dispatch(type, payload, meta, error)`** — Mutations.
- **`getAPI(id, namespace, withPrivate, autoSysCall)`**, **`hasAPI(namespace)`** — API d'acteurs.
- **`getState(goblinId)`**, **`isAlive(goblinId)`** — État et présence.
- **`kill(ids, parents, feed)`**, **`release(goblinId)`** — Détachement et libération.
- **`cancel()`**, **`fireAndForget()`**, **`isCanceled(result)`** — Contrôle du résultat.
- **`go(cmd, cmdArgs, delay)`** — Commande différée ; retourne une annulation si `delay` est fourni.
- **`defer(action)`** — Action exécutée en fin de quête (ordre inverse d'ajout).
- **`sysCall(questName, questArguments)`**, **`sysCreate()`**, **`sysKill()`** — Appels via le feed système.
- **`getDesktop(canFail)`**, **`getSystemDesktop()`**, **`getSession()`**, **`getStorage(service, session)`** — Contexte.
- **`newResponse(routing)`**, **`respArgs()`**, **`respArgsLocal()`** — Réponses bus.
- **`fail(title, desc, hint, ex)`**, **`logCommandError(ex, msg)`** — Signalement d'erreurs.

### `lib/scheduler.js` et `lib/scheduler-queue.js`

`Scheduler` détermine le mode et alimente une `SchedulerQueue` (listes `immediate`, `parallel`, `serie`). La file d'un singleton démarre active ; celle d'une instance est en pause jusqu'à la fin de `create`.

- **`pause()`**, **`resume()`** — Suspendent ou reprennent les listes `parallel` et `serie`.
- **`infos`** — Taille des listes.

### `lib/service.js`

Singleton `goblin`. Sa quête `_init` s'abonne à `warehouse.released`, `<axon-orc-added>`, `<axon-orc-removed>`, `<goblin-run>` et, si la sync est active, à `cryo-db-synced`. Elle affiche aussi la bannière de démarrage.

#### Quêtes publiques

- **`ripleyServer(db, actions, commitIds, userId)`** — (serveur) Applique les actions et retourne les persists manquants.
- **`ripleyCheckForCommitId(db, commitIds)`** — (serveur) Compare les historiques.
- **`ripleyPersistFromZero(db, goblinIds)`**, **`ripleyGetAllPersist(db)`** — (serveur) Reprise et bootstrap.
- **`ripleyClient(db)`** — (client) Synchronisation complète.
- **`ripleyCheckBeforeSync(db, noThrow)`** — Compatibilité avec le serveur.
- **`_ripleyPrepareSync(db)`**, **`_ripleyApplyPersisted(db, persisted, newCommitId, rows)`** — Internes.
- **`tryShutdown(wait)`** — Bloque les nouvelles syncs et attend au besoin celles en cours.
- **`sysCreate`**, **`sysKill`**, **`sysCall`** — Instanciation temporaire dans le feed système.
- **`status()`**, **`xcraftMetrics()`**, **`getQuestGraph()`**, **`cache-clear()`** — Diagnostic et maintenance.

### `lib/ripleySync.js`

- **`computeRipleySteps(persisted, commitCnt, limit=20)`** — Calcule les lots ; un seul lot avec un ancien serveur.
- **`applyPersisted(quest, db, actions, progress)`** — Applique un lot en transaction.
- **`wrapForSyncing(quest, db, horde, handler, progress)`** — Signale les syncs longues.
- **`RipleyWriter`** — Stream recevant les persists du serveur.
- **`SHUTTING_DOWN_KEY`** — Clé signalant l'arrêt.

### `lib/ripley.js` et `lib/ripley/cryo.js`

Middleware `persistWith` et backend Cryo. Le backend appelle `cryo.freeze`, mémorise le dernier persist et émet `<goblin-commitId-freezed>`, avec l'erreur en cas d'échec. Modes reconnus : `all`, `last`, `allbykeys`.

### `lib/guildEnforcer.js`

Construit les membres, les rangs et la politique d'enrôlement. Les invités inactifs depuis 5 minutes sont supprimés. Avec le cache activé, les utilisateurs sont stockés dans `<appData>/<appCompany>/<app>/guildEnforcer/users`, vidé au démarrage de l'application maître.

- **`shield(cmd, quest, skills)`**, **`isBlocked(goblin, cmd)`**, **`getRankingPredictions(cmd)`** — Protection des commandes.
- **`enforce(object, rank)`**, **`addGuestUser(footprint)`**, **`getUser(userId)`**, **`enroleUser(tokenData)`**, **`deroleUser(tokenData)`**, **`registerUser(userInfos)`**, **`dispose()`** — Gestion des utilisateurs.

### `lib/capsAndSkills.js`

- **`Capability.create(goblin, name, delegatable, owner)`**, **`delegate(cap, goblin, ttl, delegatable)`** — Création et délégation, éventuellement temporaire.
- **`Capability.enable(cap)`**, **`disable(cap)`**, **`fulfill(goblin, quest)`** — Activation et vérification.
- **`SkillsSet.define(refToProtect, skills)`** — Contrat requis.

### `lib/shield/db.js`

Base SQLite des utilisateurs (mode WAL). Des triggers répercutent les changements en mémoire. Méthodes : `get`, `save`, `delete`, `deleteAll`.

### `lib/appBuilder.js`

La quête `boot` générée charge le profil `goblin-<appId>`, appelle `workshop.init` si `useWorkshop` est actif, puis exécute `config.quests.boot`. Avec workshop, elle ajoute `getMandate`, `configureDesktop` et `configureNewDesktopSession`.

Options : `quests`, `logicHandlers`, `icon` (`👺`), `useWorkshop` (`true`), `desktop`, `themeContext`, `defaultTheme`, `defaultContextId`, `configureNewDesktopSessionQuest`.

### `lib/queueBuilder.js` et `lib/workerBuilder.js`

- **`buildQueue(queueName, config)`** — Singleton alimentant une `JobQueue`. Options : `sub` (obligatoire), `queueSize` (100), `queueOptions`, `jobIdGetter`. `start-worker` crée un worker temporaire, puis émet `<jobId>.done`.
- **`buildQueueWorker(queueName, config)`** — Acteur `<queue>-worker` dont la quête `work` est `config.workQuest` (obligatoire).

### `lib/smartId.js`

- **`SmartId.encode(externalId)`**, **`decode(id)`** — Encodage, y compris de `-_.!~*'()`.
- **`SmartId.from(type, externalId, encode=true)`**, **`toExternalId(id)`**, **`getUid(id)`** — Conversions.
- **`isValid()`**, **`isMalformed()`**, **`hasUid()`** — Validation.

### `lib/types.js`

- **`id(name)`** / **`IdType`** — Identifiant `name@…` avec validation du préfixe.
- **`MetaShape`** — `index`, `locale`, `scope`, `vectors` (optionnels) et `status` (`published`, `trashed`, `archived`).

### `lib/osInfo.js`, `lib/questTracer.js`, `lib/test.js`

`osInfo` fournit les noms d'hôte et d'utilisateur des empreintes. `questTracer` construit un graphe d'appels (son alimentation est désactivée). `test.js` prépare l'environnement de test.

### `lib/cache/index.js` et `lib/cache/cache.js`

`CacheLib.update(goblinId, TTL)` gère l'expiration et `CacheLib.rank(goblinName, goblinId, size)` l'éviction par `RankedCache`. L'acteur `goblin-cache` garde un état privé, publie les métriques `ranked` et `ttl` et réagit à `goblin-cache.clear`.

### `lib/cryo/manager.js`

Un lecteur et un chercheur par base, avec le handle de Cryo ou, à défaut, une connexion dédiée.

- **`reader`**, **`fullTextSearcher`**, **`getState`**, **`getIds`**, **`pickAction`** — Lecture.
- **`search`**, **`search2`**, **`searchDistance`**, **`searchDistance2`**, **`getDistinctScopes`**, **`searchRaw`** — Recherche.
- **`isPersisted`**, **`isPublished`**, **`commitStatus`** (`'none'`, `'staged'`, `'commited'`) — État de persistance.
- **`syncBroadcast(db)`** — Émet `cryo-db-synced` (500 ms de debounce).

### `lib/cryo/reader.js`

- **`getGoblinState`**, **`getGoblinIds`**, **`pickAction`** — Lecture des actions.
- **`queryArchetype(goblinType, shape, noAttach=false)`** — Requête typée, avec attachement des autres bases.
- **`queryWorkerStream(query)`** — Retourne `{stream, routingKey}`.
- **`queryEmbeddings(vectors)`**, **`attachReader`**, **`attachDB`**, **`iterateQuery`**, **`normalizeFileName`** — Fonctions complémentaires.

### `lib/cryo/search.js`

Recherche plein texte (`search`, `search2` avec score normalisé) et vectorielle (`searchDistance`, `searchDistance2`), selon `enableFTS` et `enableVEC` de [xcraft-core-cryo]. `searchRaw` extrait des références brutes des actions.

### `lib/cryo/shapes.js`

- **`LastPersistedActionShape(shape)`** — Dernière action `persist` typée.
- **`EmbeddingsShape`** — Fragment indexé et son vecteur.

### `lib/cryo/workers/sql.js`

Worker Piscina : ouvre la base en lecture seule, attache les bases requises et transmet les lignes par `MessagePort`.

### `lib/sync/index.js` et `lib/sync/hordesSync.js`

`Sync.sync(db)` regroupe les demandes et relance en cas d'échec. `HordesSync.boot()` prépare les bases puis émet `goblin.hordesSync-initialized`. Une base inconnue du serveur est renommée avant le bootstrap. `HordesSync.sync(db)` est ignorée si la base est exclue, la connexion perdue ou en lag, ou le boot inachevé. Une reconnexion relance la synchronisation.

### `lib/elf/index.js`

Définit `Elf`, `Elf.Alone`, `Elf.Spirit` et `Elf.Archetype`.

Un `Archetype` ajoute les quêtes `persist`, `insertOrCreate`, `insertOrReplace` et `$4ellen` (rejeu côté serveur). Ses propriétés statiques sont :

- `db` (obligatoire) : base Cryo ;
- `indices` : index déclarés à Cryo par la commande `_postload` ;
- `noHistory` : ne conserve que le dernier persist.

Le hook `beforePersistOnServer()` permet d'ajuster l'état avant le persist serveur. Une propriété statique `<quête>Skills` de la classe Elf déclare les compétences d'une quête. Les options du constructeur sont `session` (`{desktopId, parent}`), `ripley`, `create` (`{ttl}`) et `bus` (`{rpc}`).

#### Méthodes publiques

- **`Elf.birth(elfClass, logicClass)`**, **`Elf.configure(elfClass, logicClass)`** — Enregistrement.
- **`Elf.trial(logicClass)`**, **`Elf.Sculpt(type)`**, **`Elf.getLogic(logicClass)`** — Logique et état.
- **`Elf.getClass(type)`**, **`Elf.quests(elfClass)`**, **`Elf.goblinName(cls)`** — Introspection.
- **`Elf.newId(type)`**, **`Elf.uuid()`**, **`Elf.id(id)`** — Identifiants.
- **`Elf.createFeed(prefix)`** — Déprécié au profit de `this.newQuestFeed()`.
- **`Elf.Archetype.exist(cryo, actorId)`** — Existence, y compris d'un acteur `trashed`.
- **`this.newQuestFeed(prefix)`** — Feed lié à la quête (interdit dans `create`).
- **`this.killFeed(feedId, xcraftRPC)`**, **`this.kill(ids, parents, feed, xcraftRPC)`** — Nettoyage.
- **`this.persist()`**, **`this.insertOrCreate(id, desktopId, state, commitId)`**, **`this.insertOrReplace(id, desktopId, state)`** — Persistance.
- **`this.api(id)`** — API d'un acteur existant.
- **`this.on(eventName, listener, fromActorId)`**, **`this.emit(eventName, data, actorId)`** — Événements.
- **`this.winDesktopId()`**, **`this.desktop.id`** (promesse), **`this.desktop.emit(topic, data)`** — Fenêtres.
- **`this.cryo`**, **`this.log`**, **`this.quest`**, **`this.user`** — Services et contexte.

### `lib/elf/me.js`

Wrapper `Me` qui fusionne `quest.me` et l'instance Elf : état courant, reducers, services `cryo`, `desktop` et événements.

### `lib/elf/spirit.js`, `lib/elf/list.js`, `lib/elf/traps.js`

- **`Spirit.from(sculptedClass)`** — État proxifié à partir d'un Shredder.
- **`List`** — Tableau immutable (`push`, `map`, `deleteByValue`, `indexOf`, `includes`, `length`).
- **Traps** — `logicTraps` (payload des reducers), `stateTraps`/`mapTraps` (état), `directTraps` (serveur), `forwardTraps` (appels vers le bus), `meTraps` (acteur courant).

### `lib/elf/runner.js`

- **`init()`** — Démarre un serveur Xcraft ; vide le répertoire de configuration se terminant par `-test`.
- **`it(callback)`** — Exécute le test avec un `Me` comme `this`.
- **`dispose()`** — Arrête le serveur.

### `lib/elf/utils.js`, `lib/elf/params.js`, `lib/elf/cacheParams.js`

Réflexion (`getProperties`, `getAllFuncs`), validation (`checkId`) et cache des signatures de quêtes et de reducers.

### `lib/goblin-orc.js`

Acteur Goblin représentant une connexion au bus (orc), créé et supprimé par le service `goblin`.

#### État et modèle de données

`id` identifie l'orc et `data` contient des métadonnées clé-valeur.

#### Méthodes publiques

- **`create()`**, **`setData(key, data)`**, **`delete()`** — Cycle de vie et métadonnées.

## Licence

Ce module est distribué sous [licence MIT](./LICENSE).

---

_Ce contenu a été généré par IA_

[xcraft-core-bus]: https://github.com/Xcraft-Inc/xcraft-core-bus
[xcraft-core-busclient]: https://github.com/Xcraft-Inc/xcraft-core-busclient
[xcraft-core-cryo]: https://github.com/Xcraft-Inc/xcraft-core-cryo
[xcraft-core-book]: https://github.com/Xcraft-Inc/xcraft-core-book
[xcraft-core-pickaxe]: https://github.com/Xcraft-Inc/xcraft-core-pickaxe
[xcraft-core-shredder]: https://github.com/Xcraft-Inc/xcraft-core-shredder
[xcraft-core-stones]: https://github.com/Xcraft-Inc/xcraft-core-stones
[xcraft-core-horde]: https://github.com/Xcraft-Inc/xcraft-core-horde
[xcraft-core-host]: https://github.com/Xcraft-Inc/xcraft-core-host
[xcraft-core-etc]: https://github.com/Xcraft-Inc/xcraft-core-etc
[xcraft-core-utils]: https://github.com/Xcraft-Inc/xcraft-core-utils
[xcraft-core-log]: https://github.com/Xcraft-Inc/xcraft-core-log
[goblin-warehouse]: https://github.com/Xcraft-Inc/goblin-warehouse
[goblin-workshop]: https://github.com/Xcraft-Inc/goblin-workshop
[goblin-laboratory]: https://github.com/Xcraft-Inc/goblin-laboratory
