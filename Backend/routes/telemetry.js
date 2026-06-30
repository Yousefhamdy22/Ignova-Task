'use strict';

const router          = require('express').Router();
const influxClient    = require('../influx');
const config          = require('../config');
const tenantMiddleware = require('../middleware/tenant');

// Create the queryApi once at module load — it's stateless and cheap to hold.
// WHY: original created a new InfluxDB() client here, separate from batch-processor's
// client. Both worked but wasted a connection pool. Now they share influx.js.
const queryApi = influxClient.getQueryApi(config.INFLUX_ORG);

router.use(tenantMiddleware);

// Sanitise a value to be safe inside a Flux string literal.
// tenantID is already validated by tenantMiddleware, but deviceID comes raw from the query.
function fluxSafe(value) {
  return String(value).replace(/[\\"\n\r]/g, '');
}

// GET /api/telemetry?start=60&deviceID=sensor_01&limit=100
// start  = minutes to look back (1–1440, default 60)
// limit  = max rows returned   (1–1000, default 100)
// deviceID = optional filter
router.get('/', async (req, res) => {
  const startMin = Math.min(Math.max(parseInt(req.query.start,  10) || 60,  1), 1440);
  const limit    = Math.min(Math.max(parseInt(req.query.limit,  10) || 100, 1), 1000);

  // Build optional device filter — sanitised before interpolation
  const deviceLine = req.query.deviceID
    ? `|> filter(fn: (r) => r["deviceID"] == "${fluxSafe(req.query.deviceID)}")`
    : '';

  // tenantID is already whitelisted to [a-zA-Z0-9_-] by tenantMiddleware — safe to interpolate.
  // Using r["tenantID"] (bracket notation) is more robust for any future tag-name changes.
  const query = `
    from(bucket: "${config.INFLUX_BUCKET}")
      |> range(start: -${startMin}m)
      |> filter(fn: (r) => r["_measurement"] == "telemetry")
      |> filter(fn: (r) => r["tenantID"] == "${req.tenantID}")
      ${deviceLine}
      |> limit(n: ${limit})
  `;

  try {
    // BUG FIX: original passed a side-effect callback to collectRows, which made
    // collectRows return [undefined, undefined, ...]. Correct usage is a mapper function.
    const rows = await queryApi.collectRows(query, (row, meta) => meta.toObject(row));
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: `InfluxDB query failed: ${err.message}` });
  }
});

// GET /api/telemetry/latest — most recent reading per field per device
router.get('/latest', async (req, res) => {
  const query = `
    from(bucket: "${config.INFLUX_BUCKET}")
      |> range(start: -1h)
      |> filter(fn: (r) => r["_measurement"] == "telemetry")
      |> filter(fn: (r) => r["tenantID"] == "${req.tenantID}")
      |> last()
  `;

  try {
    const rows = await queryApi.collectRows(query, (row, meta) => meta.toObject(row));
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: `InfluxDB query failed: ${err.message}` });
  }
});

module.exports = router;
