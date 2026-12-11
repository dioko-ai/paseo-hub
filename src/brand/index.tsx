import { cn } from "../lib/utils.js";

export function CarniceriaMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-grid size-7 place-items-center rounded-md bg-foreground text-sm text-background",
        className,
      )}
    >
      C
    </span>
  );
}

export function CarniceriaLockup({ className }: { className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2 text-foreground", className)}>
      <CarniceriaMark />
      Carniceria
    </span>
  );
}
