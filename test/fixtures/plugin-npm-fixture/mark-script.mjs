import { writeFileSync } from 'node:fs';

writeFileSync(new URL('./SCRIPT_RAN', import.meta.url), 'Lifecycle script executed\n');
