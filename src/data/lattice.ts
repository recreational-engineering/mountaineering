/** Level 0 has 8 x 5 cells over the Alps; every further level halves the spacing. */
const BASE_COLS = 8;
export const BASE_ROWS = 5;
/** Points about 0.9 km apart. */
export const FINEST_LEVEL = 7;
export const LATTICE_COLS = BASE_COLS << FINEST_LEVEL;
export const LATTICE_ROWS = BASE_ROWS << FINEST_LEVEL;

