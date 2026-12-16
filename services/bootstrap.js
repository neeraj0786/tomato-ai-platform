// First boot only: create the platform's own teams (refund agent, evals) and a starter prompt and dataset.
process.env.SERVICE = 'bootstrap';
const fs = require('node:fs');
const keys = require('./keys');
const { createTeam, createKey, db } = require('./control');
const agent = createKey(createTeam({ name: 'refund-agent', budget_inr: 500, policy: 'best' }).id, 120).key;
const evals = createKey(createTeam({ name: 'evals', budget_inr: 500, policy: 'cheapest', cache_threshold: 1 }).id, 600).key;
const now = Date.now();
db.prepare('INSERT OR IGNORE INTO prompts VALUES (?,?,?,?,?,?)').run('menu-classifier', 1, 'Classify the dish into one cuisine: {{cuisines}}. Reply with the cuisine only.', '["cuisines"]', 'first version', now);
db.prepare('INSERT OR IGNORE INTO prompts VALUES (?,?,?,?,?,?)').run('menu-classifier', 2, 'You label dishes for a food delivery app. Pick exactly one cuisine from this list: {{cuisines}}. Answer with one word from the list, lowercase, nothing else.', '["cuisines"]', 'stricter output', now);
db.prepare('INSERT OR IGNORE INTO prompt_live VALUES (?,?,?)').run('menu-classifier', 1, now);
const C = 'north-indian, south-indian, chinese, italian, mughlai, street-food';
const items = [['Masala dosa', 'south-indian'], ['Paneer butter masala', 'north-indian'], ['Hakka noodles', 'chinese'], ['Margherita pizza', 'italian'], ['Mutton biryani', 'mughlai'], ['Pani puri', 'street-food'], ['Idli sambar', 'south-indian'], ['Chilli chicken', 'chinese'], ['Dal makhani', 'north-indian'], ['Vada pav', 'street-food'], ['Penne arrabbiata', 'italian'], ['Seekh kebab', 'mughlai']]
  .map(([d, e]) => ({ input: { question: d, cuisines: C }, expected: e }));
db.prepare('INSERT OR REPLACE INTO datasets VALUES (?,?,?)').run('menu-cuisines', JSON.stringify(items), now);
fs.writeFileSync(keys.file, JSON.stringify({ agent, evals }), { mode: 0o600 });
console.log(JSON.stringify({ level: 'info', service: 'bootstrap', msg: 'platform teams created' }));
process.exit(0);
