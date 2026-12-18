import { createCatalogApi } from "../library/catalog/catalogApi";
import { createCatalogCommandsApi, type CatalogCopyTarget } from "../library/catalog/catalogCommandsApi";
import { createCatalogCopies, createSaveCopyAction } from "../library/catalog/catalogCopies";

// One instance per mounted visitor. Keep the retry key across transport failures.
export function publicCopy() {
  const copies = createCatalogCopies({ commands: {
    async saveCopy(target, key) {
      const result = await createCatalogApi().resolveContext();
      if (result.status !== "ready") throw result.error;
      const { authority_era: era, authority_epoch: epoch } = result.context;
      return createCatalogCommandsApi({ headers: () => ({ era, epoch }) }).saveCopy(target, key);
    },
  } });
  return (target: CatalogCopyTarget, notify: (text: string) => void) => createSaveCopyAction({
    copies, setNotice: notice => notify(notice?.text ?? ""), refresh: () => {},
    openCopy: id => window.location.replace("/gallery#copy=" + encodeURIComponent(id)),
  })(target);
}
