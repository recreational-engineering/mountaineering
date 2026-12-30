import { describe, expect, it } from 'vitest';
import { SHEET_LAYOUT_QUERY } from '../config/alps';
import componentsCss from '../styles/components.css?raw';
import layoutCss from '../styles/layout.css?raw';

describe('bottom sheet breakpoint', () => {
  it('is the same in the scripts and both stylesheets', () => {
    expect(layoutCss).toContain(`@media ${SHEET_LAYOUT_QUERY} {`);
    expect(componentsCss).toContain(`@media ${SHEET_LAYOUT_QUERY} {`);
  });
});
