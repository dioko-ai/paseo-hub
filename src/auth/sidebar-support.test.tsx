import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, it } from "vitest";
import { SidebarMenu, SidebarProvider } from "../components/ui/sidebar.js";
import { HelpChannels, SidebarHelp } from "./sidebar-help.js";

function footerMarkup(): string {
  return renderToStaticMarkup(
    <SidebarProvider>
      <SidebarMenu>
        <SidebarHelp />
      </SidebarMenu>
    </SidebarProvider>,
  );
}

describe("the sidebar help item", () => {
  it("names itself and stays shut until it is asked", () => {
    const markup = footerMarkup();

    assert.match(markup, /Help/u);
    assert.match(markup, /aria-expanded="false"/u);
    // Nothing about support is on screen before the popover opens.
    assert.doesNotMatch(markup, /Report an issue/u);
  });
});

describe("the help popover's copy", () => {
  it("links to the project's issue tracker", () => {
    const markup = renderToStaticMarkup(<HelpChannels />);
    assert.match(markup, /href="https:\/\/github\.com\/dioko-ai\/carniceria\/issues"/u);
    assert.match(markup, />Report an issue</u);
  });

  it("opens the issue tracker in a new tab without handing it this session", () => {
    const markup = renderToStaticMarkup(<HelpChannels />);

    assert.match(markup, /target="_blank"[^>]*rel="noreferrer"/u);
  });
});
