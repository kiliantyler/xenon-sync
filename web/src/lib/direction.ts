import { Direction } from "radix-ui";

/** Maps logical edge ("start" / "end") to a physical Radix side ("left" / "right") for RTL support. */
export function useLogicalSide(logical: "start" | "end"): "left" | "right" {
  const dir = Direction.useDirection();
  if (logical === "start") return dir === "rtl" ? "right" : "left";
  return dir === "rtl" ? "left" : "right";
}
