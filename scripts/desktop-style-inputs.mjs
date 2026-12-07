import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

// The product build calls this after generating its declared stylesheet inputs.
export function validateDesktopStyleInputs(componentRoot, manifest) {
  if (!Array.isArray(manifest?.styleInputs) || !manifest.styleInputs.length)
    throw Error('Desktop component manifest must declare styleInputs');
  const root = realpathSync(componentRoot);
  for (const input of manifest.styleInputs) {
    if (typeof input !== 'string' || !input || isAbsolute(input) || /^[A-Za-z]:/.test(input) ||
        input.split(/[\\/]/).some(part => !part || part === '.' || part === '..'))
      throw Error('Invalid desktop style input: ' + input);
    try {
      const path = realpathSync(join(root, input));
      const rel = relative(root, path);
      if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) throw Error('Style input leaves the component root');
      const info = statSync(path);
      if (!info.isFile() || info.size === 0) throw Error('Expected a nonempty style file');
    } catch (error) {
      throw Error('Desktop style input is unavailable: ' + input, { cause: error });
    }
  }
}
