const mqtt = require('mqtt');

const client = mqtt.connect('mqtt://localhost:1883');

const tenantID = 'tenant_A_123';
const deviceID = 'sensor_node_01';

client.on('connect', () => {
  console.log('Connected to Mosquitto. Starting data generation...');

  setInterval(() => {
    const payload = {
      tenantID: tenantID,
      deviceID: deviceID,
      temperature: (Math.random() * (85 - 20) + 20).toFixed(2),
      humidity: (Math.random() * (90 - 30) + 30).toFixed(2),
      timestamp: new Date().toISOString()
    };

    client.publish(
      `telemetry/${tenantID}/${deviceID}`,
      JSON.stringify(payload),
      { qos: 0 }
    );
  }, 10);
});

client.on('error', (err) => {
  console.error('MQTT Error:', err.message);
});