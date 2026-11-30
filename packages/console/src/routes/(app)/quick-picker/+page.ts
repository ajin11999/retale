import { error } from "@sveltejs/kit";
import { CachePolicy, load_QuickPickerRegisters } from "$houdini";
import type { PageLoad } from "./$types";

export const load: PageLoad = async (event) => {
  const { user } = await event.parent();
  if (!user.isRoot && !user.permissions.includes("pos.quick_pick.manage")) error(403);
  return await load_QuickPickerRegisters({ event, policy: CachePolicy.NetworkOnly });
};
