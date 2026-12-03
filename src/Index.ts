import { extensionManager } from "@docsvision/webclient/System/ExtensionManager";
import { StickyNotesControl } from "./StickyNotesControl";

// Данный файл является входной точкой для сборки расширения.
// Он должен прямо или косвенно импортировать все другие файлы скриптов.

// Регистрируем расширение
extensionManager.registerExtension({
    name: "StickyNotesExtension(skz)",
    version: "1.0",
    controls: [{ controlTypeName: "StickyNotesControl", constructor: StickyNotesControl }]
});
