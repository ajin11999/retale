import { CachePolicy, load_OrderDumpList } from "$houdini";
import type { PageLoad } from "./$types";

export const load: PageLoad = async (event) => {
  return await load_OrderDumpList({ event, policy: CachePolicy.NetworkOnly });
};
