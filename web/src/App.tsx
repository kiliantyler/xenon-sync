import { AppProviders } from "@/components/AppProviders";
import { queryClient } from "@/lib/query";
import { router } from "@/router";

export default function App() {
  return <AppProviders client={queryClient} router={router} />;
}
