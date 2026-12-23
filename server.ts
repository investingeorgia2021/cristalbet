import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { registerSportsApi } from './src/server/sportsDb.ts';
import { registerHistoricalApi } from './src/server/historicalApi.ts';
import { initSchedulerFromDb } from './src/server/scheduler.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';

const app = express();
const trustProxyHops =
  process.env.TRUST_PROXY !== undefined ? Number(process.env.TRUST_PROXY) || 1 : 1;
app.set('trust proxy', trustProxyHops);
app.use(express.json({ limit: '8mb' }));

// Persistent SQLite-backed sports data, historical intelligence engine, odds history, backtesting, and CSV/Excel imports.
registerSportsApi(app);
registerHistoricalApi(app);
initSchedulerFromDb();

app.post('/api/analyze-match', async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      res.status(503).json({
        error: 'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to enable AI match analysis.',
      });
      return;
    }

    const ai = new GoogleGenAI({
      apiKey: process.env.GEMINI_API_KEY,
      httpOptions: { headers: { 'User-Agent': 'crystal-sports-analytics' } },
    });

    const { match, language } = req.body ?? {};
    if (!match || !match.homeTeam || !match.awayTeam || !match.league) {
      res.status(400).json({ error: 'Invalid match payload provided.' });
      return;
    }

    const outputLang = language === 'ka' ? 'Georgian (ქართული)' : 'English';

    const promptText = [
      `Analyze the following fixture purely from a statistical, tactical, and market-efficiency perspective.`,
      `NOTE: This is a sports intelligence briefing, NOT betting advice. Never encourage wagering or gambling.`,
      `Respond entirely in ${outputLang}.`,
      ``,
      `Match Data (provenance: ${typeof match.source === 'string' ? match.source : 'demo'}):`,
      JSON.stringify(match, null, 2),
      ``,
      `Provide a sharp, objective analytical breakdown including tactical outlook, key statistical edges, odds-implied probability comparison (Crystalbet vs market benchmark), primary uncertainty drivers, and a confidence explanation.`,
    ].join('\n');

    const interaction = await ai.interactions.create({
      model: 'gemini-helium',
      system_instruction:
        'You are a senior quantitative sports analyst for Crystal Sports Analytics. Write concise, evidence-driven tactical and statistical assessments. Never offer gambling advice or urge wagers. Explicitly respect the supplied data provenance: call data demo only when its source is demo or unknown; do not imply provider verification unless provider provenance is supplied. Always acknowledge variance and sample-size limits. Return valid JSON matching the requested schema.',
      input: promptText,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            headline: {
              type: 'string',
              description: 'Concise 6-10 word analytical headline summarizing the matchup dynamic.',
            },
            executiveSummary: {
              type: 'string',
              description: '2-3 sentence objective synthesis of form, tactical profile, and statistical balance.',
            },
            tacticalFactors: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  detail: { type: 'string' },
                  edge: { type: 'string', enum: ['home', 'away', 'balanced'] },
                },
                required: ['title', 'detail', 'edge'],
              },
              description: 'Exactly 3-4 key tactical or statistical matchup factors.',
            },
            marketEfficiencyNote: {
              type: 'string',
              description: 'Comparison between model probability, Crystalbet implied odds, and broader market benchmark.',
            },
            uncertaintyDrivers: {
              type: 'array',
              items: { type: 'string' },
              description: '2-3 key sources of variance or model uncertainty.',
            },
            confidenceRating: {
              type: 'string',
              enum: ['High', 'Moderate', 'Low'],
            },
            confidenceRationale: {
              type: 'string',
              description: '1-2 sentence explanation justifying the confidence level.',
            },
          },
          required: [
            'headline',
            'executiveSummary',
            'tacticalFactors',
            'marketEfficiencyNote',
            'uncertaintyDrivers',
            'confidenceRating',
            'confidenceRationale',
          ],
        },
      },
    });

    const raw = interaction.output_text?.trim();
    if (!raw) {
      res.status(502).json({ error: 'Empty response received from the analysis model.' });
      return;
    }

    const parsed = JSON.parse(raw);
    res.json({ analysis: parsed, model: 'gemini-helium', generatedAt: new Date().toISOString() });
  } catch (err) {
    console.error('[api/analyze-match] Analysis request failed:', err);
    res.status(500).json({ error: 'Match analysis is temporarily unavailable. Check the server logs and Gemini configuration.' });
  }
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

async function startServer() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Crystal Sports Analytics server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
