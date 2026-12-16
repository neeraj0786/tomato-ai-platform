// API keys of the platform's own clients (refund agent, eval runner), created once at first boot.
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(process.env.DATA_DIR || '.', 'platform-keys.json');
module.exports = { get: () => JSON.parse(fs.readFileSync(file, 'utf8')), file };
