'use strict';

const { InfluxDB } = require('@influxdata/influxdb-client');
const config = require('./config');

// Single shared client — one HTTP connection pool for the whole process.
// Both batch-processor (writes) and telemetry route (queries) import this.
module.exports = new InfluxDB({ url: config.INFLUX_URL, token: config.INFLUX_TOKEN });
