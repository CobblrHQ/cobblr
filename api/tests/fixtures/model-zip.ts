// A downloaded model, built in memory: a sliced 3MF (the title, designer and
// licence a slicer or MakerWorld writes into it, a plate picture, the
// per-filament grams of its slice), a PDF, a photo, all in one zip. Nothing
// here is a real person's download.
import { zipSync, strToU8 } from "fflate";
import { ordinaryPdf } from "./ordinary-document.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");

export interface FilamentUse { id: number; type: string; color: string; used_g: number }

export function threeMf(o: { title: string; designer?: string; license?: string; filaments?: FilamentUse[]; seed?: string }): Buffer {
  const meta = (k: string, v?: string) => (v ? `<metadata name="${k}">${v}</metadata>` : "");
  const model = `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">${meta("Title", o.title)}${meta("Designer", o.designer)}${meta("License", o.license)}${meta("Description", o.seed)}<resources/><build/></model>`;
  const filaments = (o.filaments ?? []).map((f) => `<filament id="${f.id}" tray_info_idx="GFA00" type="${f.type}" color="${f.color}" used_m="1.2" used_g="${f.used_g}"/>`).join("");
  const slice = `<?xml version="1.0" encoding="UTF-8"?><config><plate><metadata key="index" value="1"/><metadata key="prediction" value="3600"/>${filaments}</plate></config>`;
  return Buffer.from(
    zipSync({
      "[Content_Types].xml": strToU8(`<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`),
      "3D/3dmodel.model": strToU8(model),
      "Metadata/plate_1.png": new Uint8Array(PNG),
      "Metadata/slice_info.config": strToU8(slice),
    }),
  );
}

/** The zip a MakerWorld download is: one model folder with its parts, a PDF
 *  and a picture. */
export function modelZip(o: { name: string; title: string; designer?: string; license?: string; filaments?: FilamentUse[]; seed?: string }): Buffer {
  return Buffer.from(
    zipSync({
      [`${o.name}/${o.name}.3mf`]: new Uint8Array(threeMf(o)),
      [`${o.name}/instructions.pdf`]: new Uint8Array(ordinaryPdf()),
      [`${o.name}/cover.png`]: new Uint8Array(PNG),
    }),
  );
}
