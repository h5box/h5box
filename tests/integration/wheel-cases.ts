// Wheels of C and Rust extensions for the box's python3 (tools/toolchain/wheels/, docs/toolchain.md,
// Python 的 C 扩展): what Node (wheels.test.ts) and the browsers (tests/e2e/steps/46-wheels.mjs)
// do with them. The wheels are third-party products, never committed: tools/toolchain/wheels/build.sh
// makes them, the program package brings them (demo/apps/wheels/), and without one the cases that
// need it are skipped. Each package's recipe says how its wheel is built and, in check(), what the box
// runs once it is installed; a box gets the recipes in RECIPE_DIR.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { normalizeName, wheelName } from '../../tools/wheels.mjs';
import { APPS_DIR } from './helpers.ts';

/** The wheels of the program package (demo/apps/wheels/*.whl). */
export const WHEELS_DIR = join(APPS_DIR, 'wheels');
/** Where a box gets them. */
export const BOX_WHEELS = '/opt/wheels';
/** Where a box gets the recipes. */
export const RECIPE_DIR = '/opt/wheel-recipes';

/** The recipes, by project name (PEP 503). */
export const RECIPES: Record<string, string> = {
  regex: join(import.meta.dirname, '../../tools/toolchain/wheels/regex.sh'),
  markupsafe: join(import.meta.dirname, '../../tools/toolchain/wheels/markupsafe.sh'),
  pyyaml: join(import.meta.dirname, '../../tools/toolchain/wheels/pyyaml.sh'),
  numpy: join(import.meta.dirname, '../../tools/toolchain/wheels/numpy.sh'),
  six: join(import.meta.dirname, '../../tools/toolchain/wheels/six.sh'),
  'python-dateutil': join(import.meta.dirname, '../../tools/toolchain/wheels/python-dateutil.sh'),
  pandas: join(import.meta.dirname, '../../tools/toolchain/wheels/pandas.sh'),
  jiter: join(import.meta.dirname, '../../tools/toolchain/wheels/jiter.sh'),
  'typing-extensions': join(import.meta.dirname, '../../tools/toolchain/wheels/typing-extensions.sh'),
  'pydantic-core': join(import.meta.dirname, '../../tools/toolchain/wheels/pydantic-core.sh'),
  'annotated-types': join(import.meta.dirname, '../../tools/toolchain/wheels/annotated-types.sh'),
  'typing-inspection': join(import.meta.dirname, '../../tools/toolchain/wheels/typing-inspection.sh'),
  pydantic: join(import.meta.dirname, '../../tools/toolchain/wheels/pydantic.sh'),
  'rpds-py': join(import.meta.dirname, '../../tools/toolchain/wheels/rpds-py.sh'),
  pillow: join(import.meta.dirname, '../../tools/toolchain/wheels/pillow.sh'),
  lxml: join(import.meta.dirname, '../../tools/toolchain/wheels/lxml.sh'),
  kiwisolver: join(import.meta.dirname, '../../tools/toolchain/wheels/kiwisolver.sh'),
  contourpy: join(import.meta.dirname, '../../tools/toolchain/wheels/contourpy.sh'),
  cycler: join(import.meta.dirname, '../../tools/toolchain/wheels/cycler.sh'),
  fonttools: join(import.meta.dirname, '../../tools/toolchain/wheels/fonttools.sh'),
  packaging: join(import.meta.dirname, '../../tools/toolchain/wheels/packaging.sh'),
  pyparsing: join(import.meta.dirname, '../../tools/toolchain/wheels/pyparsing.sh'),
  matplotlib: join(import.meta.dirname, '../../tools/toolchain/wheels/matplotlib.sh'),
};

/** The program package's wheel of each recipe's project: project -> file name; a project without one is missing. */
export function packageWheels(): Map<string, string> {
  const out = new Map<string, string>();
  const files = existsSync(WHEELS_DIR) ? readdirSync(WHEELS_DIR).filter((f) => f.endsWith('.whl')).sort() : [];
  for (const f of files) {
    const project = normalizeName(wheelName(f).distribution);
    if (project in RECIPES) out.set(project, f);
  }
  return out;
}

/** The recipes as files for a box (path -> content). */
export const recipeFiles = (): { path: string; data: string }[] =>
  Object.entries(RECIPES).map(([name, file]) => ({ path: `${RECIPE_DIR}/${name}.sh`, data: readFileSync(file, 'utf8') }));

/**
 * A BusyBox shell script: pip installs `wheel` offline, with what it needs from the same directory
 * (pandas: numpy, python-dateutil, six; contourpy: numpy; pydantic: pydantic-core and three more; matplotlib: ten)
 * and what the recipe's check() needs besides (its check_needs: pillow's numpy, matplotlib's pandas), the check
 * runs, pip uninstalls all it installed, and what site-packages and /usr/bin hold then is what they held before:
 * empty directories aside, as pip leaves a namespace package's (matplotlib's mpl_toolkits; pip on Linux does too).
 */
export const installCheckUninstall = (project: string, wheel: string): string => `set -e
before=$(find /usr/lib/python3.14/site-packages /usr/bin ! \\( -type d -empty \\) | sort)
had=$(pip3 list --format=freeze 2>/dev/null)
. ${RECIPE_DIR}/${project}.sh
pip3 install -q --no-index --find-links ${BOX_WHEELS} ${BOX_WHEELS}/${wheel} \${check_needs:-}
check
pip3 uninstall -q -y $(pip3 list --format=freeze 2>/dev/null | grep -vxF "$had" | sed 's/==.*//')
after=$(find /usr/lib/python3.14/site-packages /usr/bin ! \\( -type d -empty \\) | sort)
[ "$before" = "$after" ] || { echo "left after pip uninstall:"; echo "$after" | grep -vxF "$before"; exit 1; } >&2
`;
