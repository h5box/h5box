import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: '.',
  reporter: 'list',
  workers: 1,
  use: { baseURL: 'http://localhost:5173', launchOptions: process.env.REC_EXE ? { executablePath: process.env.REC_EXE } : {} },
});
