const config = require('./config');
const { DiscoveryService } = require('./services/discovery-service');

(async () => {
  const service = new DiscoveryService({
    targetUrl: config.targetUrl,
    headless: config.headless,
    delayMs: config.discoveryDelayMs,
    timeoutMs: config.requestTimeoutMs
  });
  try {
    const cameras = await service.discover();
    console.log(JSON.stringify({
      event: 'discovery_summary',
      cameras: cameras.length,
      catalogDescriptors: cameras.length,
      active: 0,
      streamUrlsStored: false
    }));
  } catch (error) {
    console.log(JSON.stringify({
      event: 'discovery_failed',
      stage: 'navegação ou associação',
      message: String(error.message || error).slice(0, 240)
    }));
    process.exitCode = 1;
  } finally {
    await service.close();
  }
})();
