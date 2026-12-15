import { createMemoryHistory } from "@tanstack/react-router";
import { render } from "@testing-library/react";
import { AppProviders } from "@/components/AppProviders";
import { createQueryClient } from "@/lib/query";
import { createAppRouter } from "@/router";

/** Renders the full dashboard router + provider stack at an in-memory path for UI tests. */
export function renderApp(path: string) {
  const client = createQueryClient();
  const router = createAppRouter(client, createMemoryHistory({ initialEntries: [path] }));
  const result = render(<AppProviders client={client} router={router} delayDuration={0} />);
  return { ...result, client, router };
}
