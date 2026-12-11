import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { FAVICON_SVG } from "./favicon.js";
import { CarniceriaLockup, CarniceriaMark } from "./index.js";

describe("Carniceria brand assets", () => {
  it("exposes the product name beside a decorative monogram", () => {
    assert.match(renderToStaticMarkup(<CarniceriaMark />), /aria-hidden="true"/u);
    assert.match(renderToStaticMarkup(<CarniceriaLockup />), /Carniceria/u);
  });

  it("ships a rounded tile favicon", () => {
    assert.match(FAVICON_SVG, /viewBox="0 0 48 48"/u);
    assert.match(FAVICON_SVG, /<rect width="48" height="48" rx="10"/u);
  });
});
