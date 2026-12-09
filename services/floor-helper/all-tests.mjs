// `node --test services/floor-helper` entry for Node 21+, where a directory argument is
// resolved as a module (package.json "main") rather than searched. Node 20 searches the
// directory itself and finds test/*.test.mjs directly. The server is server.mjs.
import './test/refusal.test.mjs';
import './test/helper.test.mjs';
import './test/config.test.mjs';
