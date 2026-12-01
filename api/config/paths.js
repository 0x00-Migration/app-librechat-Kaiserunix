const fs = require('fs');
const path = require('path');

const defaultRoot = path.resolve(__dirname, '..', '..');
const appDataDir = process.env.ACDE_APP_DATA ? path.resolve(process.env.ACDE_APP_DATA) : null;
const webDistDir = process.env.ACDE_WEB_DIST ? path.resolve(process.env.ACDE_WEB_DIST) : null;

const resolvedUploads = appDataDir
  ? path.join(appDataDir, 'uploads')
  : path.resolve(defaultRoot, 'uploads');
const resolvedImageOutput = appDataDir
  ? path.join(appDataDir, 'images')
  : path.resolve(defaultRoot, 'client', 'public', 'images');

if (appDataDir) {
  try {
    fs.mkdirSync(resolvedUploads, { recursive: true });
    fs.mkdirSync(resolvedImageOutput, { recursive: true });
  } catch {
    // Non-fatal; individual writers also ensure directories
  }
}

module.exports = {
  root: appDataDir || defaultRoot,
  uploads: resolvedUploads,
  clientPath: webDistDir || path.resolve(defaultRoot, 'client'),
  dist: webDistDir || path.resolve(defaultRoot, 'client', 'dist'),
  publicPath: appDataDir || webDistDir || path.resolve(defaultRoot, 'client', 'public'),
  fonts: webDistDir
    ? path.join(webDistDir, 'fonts')
    : path.resolve(defaultRoot, 'client', 'public', 'fonts'),
  assets: webDistDir
    ? path.join(webDistDir, 'assets')
    : path.resolve(defaultRoot, 'client', 'public', 'assets'),
  imageOutput: resolvedImageOutput,
  structuredTools: path.resolve(__dirname, '..', 'app', 'clients', 'tools', 'structured'),
  pluginManifest: path.resolve(__dirname, '..', 'app', 'clients', 'tools', 'manifest.json'),
};
