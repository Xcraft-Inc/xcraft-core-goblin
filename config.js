'use strict';

/**
 * Retrieve the inquirer definition for xcraft-core-etc
 */
module.exports = [
  {
    type: 'confirm',
    name: 'enableCryo',
    message: 'enable action store via Cryo',
    default: false,
  },
  {
    type: 'confirm',
    name: 'actionsSync.enable',
    message: 'enable actions store synchronization for Cryo',
    default: false,
  },
  {
    type: 'confirm',
    name: 'actionsSync.isServer',
    message: 'act as sync server',
    default: false,
  },
  {
    type: 'list',
    name: 'actionsSync.excludeDB',
    message: 'list of excluded databases from the sync',
    default: [],
  },
  {
    type: 'input',
    name: 'actionsSync.checkpointMod',
    message: 'Upsert the checkpoint each X persists',
    default: 1000,
  },
  {
    type: 'input',
    name: 'actionsSync.bootstrapLimit',
    massage: 'bootstrap needed if the distance is more than this value',
    default: 20000,
  },
  {
    type: 'confirm',
    name: 'enableGuildEnforcerCache',
    message: 'enable the guild enforcer SQLite cache database',
    default: false,
  },
];
