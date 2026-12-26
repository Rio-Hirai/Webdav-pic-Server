const fs = require("node:fs");
const tls = require("node:tls");

function loadSSLOptions(certPath, keyPath) {
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) {
    throw new Error("[TLS] SSL_CERT_PATH と SSL_KEY_PATH の両方が必要です");
  }
  try {
    return { cert: fs.readFileSync(certPath), key: fs.readFileSync(keyPath) };
  } catch (cause) {
    throw new Error("[TLS] 証明書または秘密鍵を読み込めません", { cause });
  }
}

function validateRestartSettings() {
  const settings = require("./config").readRestartSettings();
  const options = loadSSLOptions(settings.SSL_CERT_PATH, settings.SSL_KEY_PATH);
  if (options) tls.createSecureContext(options);
  return { settings, sslOptions: options };
}

module.exports = { loadSSLOptions, validateRestartSettings };
