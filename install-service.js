'use strict';
// Run as Administrator: node install-service.js

const path = require('path');
const { Service } = require('node-windows');

const svc = new Service({
  name:        'DisguiseCMS',
  description: 'Disguise Content Management System — auto-starts on boot',
  script:      path.join(__dirname, 'server.js'),
  env: [{ name: 'DISGUISE_CMS_SERVICE', value: '1' }],
  nodeOptions: []
});

svc.on('install', () => {
  console.log('Service installed. Starting…');
  svc.start();
});

svc.on('start', () => {
  console.log('DisguiseCMS service started successfully.');
});

svc.on('error', err => {
  console.error('Service error:', err);
});

svc.install();
