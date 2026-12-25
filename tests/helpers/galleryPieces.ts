// What the Gallery brings after it opens (components/later): brought before the tests, each window opens at once, as it does once the page is quiet.
import { Playbar } from "../../src/components/Playbar";
import { GALLERY_WINDOWS } from "../../src/features/library/catalog/GalleryWindows";
import { SELLING_WINDOWS } from "../../src/features/store/seller/useSelling";

export const bringGalleryPieces = () => Promise.all([Playbar, ...GALLERY_WINDOWS, ...SELLING_WINDOWS].map((piece) => piece.preload()));
