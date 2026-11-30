import { loadViewer } from "$lib/server/viewer";
import type { LayoutServerLoad } from "./$types";

export type { Viewer } from "$lib/server/viewer";

export const load: LayoutServerLoad = ({ cookies }) => loadViewer(cookies);
