/**
 * Showcase
 *
 * The rendering studio: every registered geometry source — ordinary surfaces,
 * minimal surfaces, non-orientable topology, hyperbolic tilings — in one
 * picker, with the full Look/Render controls, borders, relaxation, and OBJ
 * export. This is the demo you open to actually make a picture; the labs
 * (`/demos/tile-lab/`, `/demos/relax-lab/`) are where features are verified.
 */

import { surfaceDemo } from '../_shared/surfaceDemo.ts';

surfaceDemo({ defaultSource: 'Vase' });
