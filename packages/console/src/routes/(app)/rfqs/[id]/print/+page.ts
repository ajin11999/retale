import { CachePolicy, load_RfqPrintDetail, load_RfqPrintRefData } from "$houdini";
import { get } from "svelte/store";
import type { PageLoad } from "./$types";

export const load: PageLoad = async (event) => {
  const detail = await load_RfqPrintDetail({
    event,
    variables: { id: event.params.id },
    policy: CachePolicy.NetworkOnly,
    blocking: true,
  });
  const { user } = await event.parent();
  const rfq = get(detail.RfqPrintDetail).data?.rfq;
  const canReadVendorCodes = user.isRoot || user.permissions.includes("vendor.variant_code.manage");
  const refs = await load_RfqPrintRefData({
    event,
    variables: { vendorId: canReadVendorCodes ? rfq?.vendorId ?? null : null },
    policy: CachePolicy.NetworkOnly,
  });

  return { ...detail, ...refs, canReadVendorCodes };
};
