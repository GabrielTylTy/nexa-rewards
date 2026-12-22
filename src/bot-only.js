'use strict';
const { loadEnv } = require('./env'); loadEnv();
const { createApp } = require('./server');
createApp().bot.startPolling();
