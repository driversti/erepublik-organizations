import express from 'express';

export function createControlServer({ runner, token }) {
  const app = express();

  app.post('/run', (req, res) => {
    if (!token || req.get('X-Crawler-Token') !== token) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    try {
      const { snapshotId } = runner.start();
      return res.status(202).json({ snapshotId });
    } catch (err) {
      if (err.code === 'ALREADY_RUNNING') {
        return res.status(409).json({ error: 'snapshot already running', snapshotId: err.snapshotId });
      }
      console.error(`[control] /run failed: ${err.message}`);
      return res.status(500).json({ error: 'internal error' });
    }
  });

  app.get('/status', (_req, res) => {
    res.json(runner.getStatus());
  });

  return app;
}
