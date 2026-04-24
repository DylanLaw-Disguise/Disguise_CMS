'use strict';
// Run as Administrator: node uninstall-service.js

const path = require('path');
const { Service } = require('node-windows');

const svc = new Service({
  name:   'DisguiseCMS',
  script: path.join(__dirname, 'server.js')
});

svc.on('uninstall', () => {
  console.log('DisguiseCMS service uninstalled.');
});

svc.uninstall();
