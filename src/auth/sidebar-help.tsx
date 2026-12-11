import { CircleQuestionMark } from "lucide-react";
import { Button } from "../components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "../components/ui/popover.js";
import { SidebarMenuButton, SidebarMenuItem } from "../components/ui/sidebar.js";

export function HelpChannels() {
  return (
    <div className="grid gap-2 text-muted-foreground">
      <Button asChild variant="link">
        <a href="https://github.com/dioko-ai/carniceria/issues" target="_blank" rel="noreferrer">
          Report an issue
        </a>
      </Button>
    </div>
  );
}

/**
 * Help sits in the sidebar footer rather than a page: it is asked from wherever you got stuck,
 * and a popover answers there instead of taking the destination away. It reads as a destination
 * (icon, label, tooltip when collapsed) so it needs no explaining next to the ones above it.
 */
export function SidebarHelp() {
  return (
    <SidebarMenuItem>
      <Popover>
        <PopoverTrigger asChild>
          <SidebarMenuButton tooltip="Help">
            <CircleQuestionMark aria-hidden="true" />
            <span>Help</span>
          </SidebarMenuButton>
        </PopoverTrigger>
        <PopoverContent align="start" side="top" sideOffset={4} aria-label="Help" className="w-64">
          <HelpChannels />
        </PopoverContent>
      </Popover>
    </SidebarMenuItem>
  );
}
