import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Local development reads ../config.env. Variables already set take priority.
const file = fileURLToPath(new URL('../config.env', import.meta.url));
if (existsSync(file)) process.loadEnvFile(file);
