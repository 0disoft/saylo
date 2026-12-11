import { access } from 'node:fs/promises';
import path from 'node:path';

export async function findReleaseBrowser(engine, supplied, { consumer = 'sveltekit', cwd = process.cwd() } = {}) {
  const windows = process.platform === 'win32';
  const mac = process.platform === 'darwin';
  const chromeMac = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  const programFiles = process.env.PROGRAMFILES ?? 'C:/Program Files';
  const programFiles32 = process.env['PROGRAMFILES(X86)'] ?? 'C:/Program Files (x86)';
  const explicit = supplied || (engine === 'firefox' ? process.env.FIREFOX_BIN : consumer === 'astro' ? process.env.CHROME_BIN : undefined);
  let candidates;
  if (explicit) candidates = [explicit];
  else if (engine === 'firefox') candidates = windows ? [path.join(programFiles, 'Mozilla Firefox/firefox.exe'),
    path.join(programFiles32, 'Mozilla Firefox/firefox.exe')]
    : mac ? ['/Applications/Firefox.app/Contents/MacOS/firefox'] : ['/usr/bin/firefox', '/usr/local/bin/firefox'];
  else if (windows) candidates = [path.join(programFiles, 'Google/Chrome/Application/chrome.exe'),
    path.join(programFiles32, 'Microsoft/Edge/Application/msedge.exe')];
  else if (mac && consumer === 'sveltekit') candidates = [chromeMac, '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
  else candidates = ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome',
    ...(consumer === 'sveltekit' ? [] : [chromeMac])];
  for (const file of candidates) {
    const executable = path.resolve(cwd, file);
    try { await access(executable); return executable; }
    catch (error) { if (explicit && consumer === 'sveltekit') throw error; }
  }
}
