// Public exports for the shared web components package.
export { JsonField } from "./JsonFieldLazy";
export type { JsonFieldProps, JsonEval } from "./JsonField";

export { PickToLight, type LightPickLine } from "./PickToLight";
export {
  PlatformWebProvider,
  RecordPhoto,
  type RecordPhotoProps,
  LocationPicker,
  type LocationPickerProps,
  type PickedHolder,
  LocationChips,
  type LocationChipsProps,
  usePlatformWeb, useViewerRole, useActiveWorkspaceSlug,
  useFlowHost,
  type FlowComponent,
  type FlowRegistry,
} from "./context";
export { useCan, useCapabilities, useMayDelete, useRoleAtLeast, capabilityAllows, myCapabilitiesKey, type MyCapabilities, type CapabilitySource } from "./can";
export { rowOpen, ROW_OWN_CONTROLS } from "./row-open";
export { EntityActionsBar, useRecordActions } from "./EntityActionsBar";
export { HoldsQuiet, OnceQuiet, useOnceQuiet, PAGE_HOLD_CAP_MS, PageHoldsStill, usePageShowsAtOnce } from "./OnceQuiet";
export { changedFrom, editOf, useRecordAsOpened, type Edit } from "./changed-from";
export { useRecordEdits, withSaved } from "./record-edits";
export { RecordHeaderChips } from "./RecordHeaderChips";
export { AllergenPills, allergenWords } from "./AllergenPills";
export { RecordDisposition } from "./RecordDisposition";
export { RecordLoan } from "./RecordLoan";
export { LentChip } from "./LentChip";
export { BulkShareWith } from "./BulkShareWith";
export type { SuggestedEdit } from "./types";
export { BulkGiveTo } from "./BulkGiveTo";
export { RecordFaces, FaceSection, FacesOn, faceShows, useFaces, useFaceOn } from "./faces";
export { useInvokeEntityAction } from "./use-invoke-action";
export { useLater, type Later } from "./use-later";
export { movedUnderSentence, useFieldDraft, type FieldDraft } from "./use-field-draft";
export { useSentWords, type SentWords } from "./use-sent-words";
export { useFieldPresentation, PresentationGate, type FieldPresentation } from "./field-presentation";
export { stillAsking, useStillAsking } from "./still-asking";
export { refreshAfterStockChange } from "./stock-refresh";
export { runAction, useRunAction, useRunWithUndo, useRunIssuedUndo, pressIssuedUndo, offerUndo, runUndoSteps, UNDO_REFUSED, undoStepsOf, refreshAfterAction, shownOf, queryShowsKinds, affectedKindsOf, type ActionBody, type ActionRun, type ActionAffected, type KindMeta, type UndoStep, type RunOptions } from "./run-action";
export { changeWorkspaceShape, useChangeWorkspaceShape, afterWorkspaceShapeChange, queryFollowsWorkspaceShape, type ShapeMeta, type ChangeShapeOptions } from "./workspace-shape";
export { ActionOutcome } from "./ActionOutcome";
export { AskBeforeRun, type Asking } from "./AskBeforeRun";
export { summariseParts, summaryLine, type TileSummary } from "./tileSummary";
export { EntityChip } from "./EntityChip";
export { SubjectLink, subjectRoute } from "./SubjectLink";
export { EntityThumb } from "./EntityThumb";
export { PhoneRecordList, usePhoneLayout, type PhoneRecordRow, type PhoneRecordListProps } from "./PhoneRecordList";
export { Swatch } from "./Swatch";
export { ColourInput } from "./ColourInput";
export { entityInitial } from "./entity-initial";
export { EntityPhoto, type EntityPhotoProps, type PhotoAspect } from "./EntityPhoto";
export {
  wantsSwatch,
  colorSwatch,
  swatchHex,
  swatchFill,
  resolveSwatchHex,
  pickThumb,
  type SwatchFieldDef,
  type ThumbChoice,
} from "./swatch-pick";
export {
  buildLocationForest,
  flattenLocationForest,
  makeAreaResolver,
  groupContainersByArea,
  ancestorIds,
  flattenAreaForest,
  LOCATION_GROUP_KEY,
  type LocationNode,
  type LocationAccessors,
  type FlatLocation,
  type AreaContainerGroup,
  siblingOrder,
} from "./locationTree";
export { EntityTile, TILE_GRID, TILE_TITLE, distinctSubtitle, countBadge } from "./EntityTile";
export { ViewModeToggle, useViewMode, type ViewMode } from "./ViewModeToggle";
export { reloadPicture, useImageSrc } from "./useImageSrc";
export { brokenPictureCount, reportBrokenPicture } from "./brokenPictures";
export { walkPages, type WalkedList } from "./list-pages";
export { openAuthedFile, type OpenAuthedFileOptions } from "./openAuthedFile";
export { FileIntake, FileIntakePanels, useFileIntake, describeLine, type IntakeLine, type FileIntakeOptions } from "./FileIntake";
export { sendUpload, uploadErrorOf, uploadJson, UploadError, type SendUploadOptions } from "./upload-client";
export { TableFileIntake, intakeSummary, type TableFileIntakeResult, type AskField } from "./TableFileIntake";
export { SnippetText } from "./SnippetText";
export { TableConnectorImport, importSummary, type SectionOutcome } from "./TableConnectorImport";
export { MutationError, errorSentence } from "./MutationError";
export { LinkInput, type LinkInputProps } from "./LinkInput";
export { PasswordInput, SecretInput, AddressInput, NOT_A_LOGIN, type PasswordInputProps } from "./PasswordInput";
export { NounChoiceButtons, nounChoiceHeading } from "./NounChoice";
export { SegmentedChoice, SEGMENTED_MAX, type SegmentedOption } from "./SegmentedChoice";
export { rovingRadio, type RovingRadioProps } from "./roving-radio";
export { useCloseToOrigin } from "./close-to-origin";
export { BulkActionBar } from "./BulkActionBar";
export { lazyOverlay } from "./lazy-overlay";
export { useTickedRows, tickedRowsKey, type ClearForUndo } from "./ticked-rows";
export { SelectableTile, SELECTED_TILE, type SelectableTileProps } from "./SelectableTile";
export { PhotoSourceBadge, AiMark } from "./PhotoSourceBadge";
export { FooterActionPopover, type FooterActionPopoverProps } from "./FooterActionPopover";
export { BulkTagAction } from "./BulkTagAction";
export { MoveToChoices, readRecentPlaces, noteRecentPlace, type PlaceChoice } from "./MoveToChoices";
export { CustomFieldsPanel, FieldValueEditor, RelationSelect, MemberSelect } from "./CustomFieldsPanel";
export { WebFactLine, WebFactSourceWords } from "./WebFactLine";
export { MissingDetailsBar, MissingDetailsReviewDialog, RecordMissingDetailsOffer } from "./MissingDetails";
export { ConnectAiFillsMore, hasEmptyProductField, useProductFacts } from "./useProductFacts";
export { TipLine, pickTip, registerTip, registeredTips, type Tip, type TipState, type TipStripProps } from "./tips";
export { useRecordInPath, type RecordInPathOptions } from "./useRecordInPath";
export { EditableCell, type EditableCellDef } from "./EditableCell";
export {
  isForeign,
  byPriorityThenRecent,
  type FeedbackSource,
  type FeedbackSourceItem,
  type FeedbackUpdate,
} from "./feedback-source";
export { FeedbackCard, PriorityChip, FEEDBACK_STATUSES, fbStatusLabel } from "./FeedbackCard";

export { fieldControl, fieldInputText, valueFromInput, type FieldControl, type FieldValueDef } from "./fieldControl";
export { MoneyInput, MoneyValueInput, type MoneyInputProps } from "./MoneyInput";
export { AddressPicker, AddressView, type AddressPickerProps } from "./AddressPicker";
export { packFields, fieldNeed, MIN_COL_PX, GAP_PX, type FieldNeed, type FieldSpace, type FieldPacking, type PackedCell, type PackOptions } from "./field-pack";
export { FieldPack, fieldPackControlClass, type FieldPackItem } from "./FieldPack";
export { SavedMark, useSavedMark } from "./saved-mark";
export { IdentityProblems, UnlockButton, identityConfirmMessage, useIdentityGuard, type IdentityGuard, type IdentityRef } from "./identity-lock";
export { EditField, EditSelect, FieldLabel, LabeledField, MovedUnderNote, editFieldNeed, editFieldItem, editFieldText, lengthNote, moneyFieldItem, usedValueFieldItem, type EditFieldProps } from "./EditField";
export { relativeTime } from "./relativeTime";
export { FieldRenderer, boolLabel, boolTruthy, NoImage } from "./FieldRenderer";
export {
  NOTE_SUFFIX,
  canCarryNote,
  offersClarifier,
  isNoteKey,
  noteKey,
  noteOf,
  valueWithNote,
} from "./field-note";
export { Markdown, MarkdownText, stripMarkdown } from "./Markdown";
export { MarkdownEditor } from "./MarkdownEditor";
export { MarkdownOutsideLink, isOutsideLink } from "./markdown-link";
export { QrCode } from "./QrCode";
export { SelectBox } from "./SelectBox";
// The wall QR sheet, shared with every app on the engine so its warning cannot drift (#6738).
export { printJoinSheet, joinSheetText, joinSheetHtml, joinSheetRole, type JoinSheetOptions, type JoinSheetRole, type JoinSheetPace, type JoinSheetText } from "./join-sheet";
export { DocThumb, docThumbFor } from "./DocThumb";
export {
  FilePreview,
  registerFilePreviewRenderer,
  registerFileThumbRenderer,
  thumbDrawerFor,
  type ThumbDrawer,
  unregisterFilePreviewRenderer,
  useFilePreviewRegistry,
  canPreviewFile,
  type PreviewRendererProps,
} from "./filePreview";
export { SandboxedRenderer, registerSandboxedRenderer } from "./SandboxedRenderer";
export {
  DashboardTile,
  TileCollapseContext,
  registerDashboardWidget,
  unregisterDashboardWidget,
  useDashboardWidgets,
  type DashboardWidgetProps,
  type DashboardWidgetSpec,
  type DashboardInstance,
  type TileCollapse,
} from "./dashboardWidgets";
export { BackToTop } from "./BackToTop";
export { CatalogTypeahead, type CatalogTypeaheadHit } from "./CatalogTypeahead";
export { usePageTitle } from "./usePageTitle";
export { usePageWidth, type PageWidth } from "./usePageWidth";
export { useCreateDoor, CREATE_PARAM } from "./useCreateDoor";
export { AskCobbAbout } from "./AskCobbAbout";
export { ContextChip } from "./ContextChip";
export { openDiscussion, discussionRecordOf, type DiscussionRecord } from "./open-discussion";
export { RecordRow, recordRowMarks } from "./RecordRow";
export { toggleRecordInContext, nounForKind, labelForSet } from "./toggle-record-context";
export {
  usePublishChatContext,
  getChatPageContext,
  type ChatPageContext,
  type ChatSelection,
  getChatSelection,
  publishRowSelection,
  publishBarSelection,
  clearBarSelection,
  publishTextSelection,
  clearChatSelection,
  useChatSelection,
  usePublishRowSelection,
  useAskCobbAboutSelection,
  useSelectionResolver,
  subscribeChatSelection,
  resolveSelectionText,
  type ResolvedSelection,
} from "./chat-context";
// Contributed detail panels — a module putting UI on another module's detail
// page without either side importing the other. Host registers components,
// manifests declare placement.
export {
  ContributedDetailPanels,
  useContributedDetailPanels,
  registerDetailPanel,
  unregisterDetailPanel,
  awaitPanelRegistrations,
  panelRegistrationsDone,
  hasDetailPanel,
  UNIVERSAL,
  KERNEL_PANELS,
  type EntityDetailPanelCtx,
  type ContributedPanelSpec,
  type PanelRecordShape,
  panelShows,
  collectionNameOf,
  type DetailPanelComponent,
  ContributedViewToolbar,
  useViewToolbarPending,
  registerViewToolbar,
  ContributedTagToolbar,
  registerTagToolbar,
  type ViewToolbarCtx,
  type ViewToolbarComponent,
  type TagToolbarCtx,
  type TagToolbarComponent,
} from "./panels";
export { groupBySection, type SectionLike } from "./field-sections";
export { Modal } from "./Modal";
export { LabelBanner, RecordBanner, inkOn, type BannerLabel } from "./RecordBanner";
export { RecordFormModal } from "./RecordFormModal";
export { SHORTCUTS, isShortcut, keyCap, typingIn, OPEN_SHORTCUTS_EVENT, type Shortcut, type KeyLike } from "./shortcuts";
export { lockPageScroll, useLockPageScroll } from "./scrollLock";
export { ContentsPanel, useHoldsContents } from "./ContentsPanel";
export { RecordGone, isRecordGone } from "./RecordGone";
export { ToastProvider, useToast, ERROR_WITHOUT_WORDS } from "./ToastContext";
export { ConfirmProvider, useConfirm } from "./ConfirmContext";
export { usePhotoPick, usePhotoCaptureHost, requestCapturedPhoto, photoFile, type PhotoRequest } from "./photo-capture";
export { UnitInput } from "./UnitInput";
export { InboxWaitingStrip } from "./InboxWaitingStrip";
export { ClockPersonSelect, PersonSelect, usePersonName, useMemberName } from "./PersonSelect";
export { useUnits, type UseUnits } from "./useUnits";
export { formatQuantity, formatUnit, resolveUnit, convertQuantity, unitLens, usedInUnit, isMeasuredUnit } from "./units";
export { QuantityField, MEASURED_MIN, type QuantityFieldProps } from "./QuantityField";
export { AmountControl } from "./AmountControl";
export { StockStepper } from "./StockStepper";
export { NumberStepper, type NumberStepperProps } from "./NumberStepper";
export { TypeableNumber, readTypedNumber } from "./TypeableNumber";
export { StickyBottomBar } from "./StickyBottomBar";
export type {
  FieldRendererId,
  FieldType,
  PlatformAction,
  PlatformDormantAction,
  PlatformActionBinding,
  PlatformFieldDef,
  PlatformPerson,
  PlatformResolvedEntity,
  PlatformWebApi,
  PlatformWaitingScan,
  PlatformUnitDef,
  PlatformUnitInput,
  PlatformUnitVocabulary,
  UnitDisplayMode,
} from "./types";

// Browser Bluetooth label printing. Shared because two surfaces print: the
// Printers config page (test print) and the labels queue (your real labels).
export {
  isWebBluetoothAvailable, NO_WEB_BLUETOOTH,
  connectPrinter, closePrinter, printToSession, printBatchOverBluetooth,
  printLabelOverBluetooth, renderLabelBitmap, renderLabelPng, labelLayoutFor, fitCaptionPx, captionBox, encodeForPrinter,
  // Walk-up: a session held across prints, so one label at a time costs
  // neither a chooser nor a reconnect.
  heldPrinterSession, printOneOverBluetooth, heldPrinterName, releaseHeldPrinter,
  // Inline connect: pair + auto-detect a known model, then persist it with no hand-entry.
  pairBluetoothPrinter, settingsFromProfile,
  // Labels per feed for a printer's loaded media (n-up), so an accumulate loop
  // knows how many labels fill one sheet.
  tileCount,
  type BluetoothPrinterSettings, type LabelContent, type PrinterSession,
  type BatchItem, type BatchResult,
} from "./bluetooth-label";

// Live progress of the print batch in flight — a taskbar-style count for the
// Live-box printer icon. Bluetooth publishes it per label from
// printBatchOverBluetooth; a network send publishes a transient count around the
// job submit via setPrintProgress. Read by the Live box.
export {
  getPrintProgress, setPrintProgress, subscribePrintProgress, usePrintProgress,
  type PrintProgress,
} from "./print-progress";

// The generic print directive: how a module asks the platform to put something
// on paper without either side learning the other's job.
export {
  runPrintDirective, printDirectiveOf,
  type PrintDirective, type PrintDirectiveResult,
} from "./print-directive";
export { localBridgeOf } from "./local-bridge";

// Serial (Web Serial) printing — for Bluetooth CLASSIC / SPP label printers a
// browser cannot reach over Web Bluetooth. Shares renderLabelBitmap +
// encodeForPrinter with the Bluetooth path; only the pipe differs.
export {
  isWebSerialAvailable, NO_WEB_SERIAL,
  pairSerialPrinter, heldSerialSession, heldSerialPrinterOpen, releaseHeldSerialPrinter,
  printOneOverSerial, printBatchOverSerial, identifySerialPrinter, readSerialPrinterStatus,
  type SerialSession, type SerialBatchItem, type SerialBatchResult, type SerialPortLike,
  type SerialPrinterIdentity,
} from "./serial-printer.js";

// Testing a bridge on the user's own machine — the server cannot reach it.
export {
  isLocalBridgePrinter, testLocalBridge, clientFor, readLocalBridgeStatus, printerDisplayName, bridgeInstanceInfo,
  discoverLocalPrinters, LOCAL_BRIDGE_URL, LABEL_PRINTER_DRIVERS, type DiscoveredPrinter,
} from "./bridge-printer.js";

// Turns a browser pairing failure into something actionable — notably Chrome's
// "Unsupported device.", which is the signature of a Bluetooth CLASSIC printer
// that needs the serial route rather than a defective one.
export { explainPairingFailure, type PairingFailure, type PairingRemedy } from "./pairing-errors.js";
export { deviceRefusal, type DeviceDoor } from "./device-refusal";

// ONE door for connecting a label printer. The Bluetooth-vs-serial split is our
// transport detail, never the user's choice — see the file header.
export {
  getPrinterStatus, setPrinterStatus, clearPrinterStatus, subscribePrinterStatus,
  usePrinterStatus, describePrinterStatus, type PrinterStatusReading,
  reportedMedia, needsReportedRemember, describeReportedMedia, type ReportedMedia,
} from "./printer-status.js";
// How a printer is REACHED — what tells two entries for one machine apart.
export {
  printerReach, printerConnectionLabel, isTabHeldConnection, hasDuplicateName,
  type PrinterReach,
} from "./printer-connection.js";
// The local bridge's live view — what it holds, and the controls to change it.
export {
  useBridgeLive, readBridgeLive, setBridgeLink,
  type BridgeLive, type BridgeInstanceLive, type BridgeLinkState,
} from "./bridge-live.js";
export { BridgePrinterCard } from "./BridgePrinterCard";
export { BatteryGauge, PrinterReadout, batteryTone } from "./BatteryGauge";
export { ConnectPrinterModal, type ConnectPrinterModalProps, type ConnectPrinterInput } from "./ConnectPrinterModal";
export { MoveToInstanceModal, MoveToInstancePanel, type MoveToInstanceModalProps, type MoveToInstancePanelProps } from "./MoveToInstanceModal";
export { AssortmentCard, type AssortmentCardProps, type AssortmentKind } from "./AssortmentCard";
export { scrimAlpha, scrimAlphaFor, percentileLuma } from "./photo-scrim";
export { HIDE_WHEN_OVERLAY_OPEN, HIDE_WHEN_COVERED, OverlayFlag, useOverlayOpenFlag } from "./overlay-open";
export { downloadBlob } from "./download-blob";
export { withPngDpi, readPngDpi, isPng, crc32, dpiToPixelsPerMetre } from "./png-dpi";
export { YIELDING_CLASS, useYieldToContent, pressableBeneath, samplePoints } from "./yield-to-content";
export { FloatingChrome, type FloatingChromeProps, type FloatingAnchor } from "./FloatingChrome";
export { registerBottomChrome, registerCornerChrome, stackBottomChrome, stackCorner, cornerSide, bottomClearance, layoutDockNow, BOTTOM_CHROME_HEIGHT_VAR, BOTTOM_CLEARANCE_VAR, CORNER_STACK, CORNER_GAP, CORNER_STACK_VAR } from "./bottom-dock";
export { useLayerStack, topLayerZ, stackedZ, isTopLayer, inTopLayer } from "./layer-stack";
export { useDialogFocus, tabbables } from "./useDialogFocus";
export { DragInput, type DragInputProps } from "./DragInput";
export { OverlayLayer, PopoverLayer, BackdropLayer, useCloseOnPageScroll, clampToViewport, POPOVER_GUTTER, OVERLAY_LAYER_CLASS, POPOVER_LAYER_CLASS, BACKDROP_LAYER_CLASS, type LayerProps, type PopoverLayerProps } from "./fixed-layers";
export { AnchoredPopover, type AnchoredPopoverProps } from "./AnchoredPopover";
export { Code } from "./Code";
export { LiveSurfaceProvider, useOverLiveSurface } from "./live-surface";
export { describeUnreadableBody } from "./unreadableBody";

// The one door to a local address from the browser (see local-network.ts).
export {
  localFetch, isLocalAddress, localAccessAllowed, allowLocalAccess, revokeLocalAccess, LocalAccessDenied,
} from "./local-network.js";
export { viewCardFields, CARD_FIELDS_ON_CARD, type ViewCardFields } from "./view-card-fields";
export { SearchInput, type SearchInputProps } from "./SearchInput";
export { CollectionHeader, HEADER_CONTROL, headerButton } from "./CollectionHeader";
export { ExportCsvButton } from "./ExportCsvButton";
export { usePhotoSuggestions, usePhotoSuggestionFor, suggestedSrcFor, pictureStateFor, PICTURE_STATE_TEXT, markShownBeside, useShownBeside } from "./photoSuggestions";
export type { PictureState } from "./photoSuggestions";
export type { PhotoSuggestionRow } from "./types";
export { Lightbox, type LightboxItem, type LightboxProps, type LightboxVerb } from "./Lightbox";
export { OverlayCloseButton } from "./OverlayCloseButton";
export { acceptsFile, clipboardFiles, clipboardImageFiles, imageUrlFrom, payloadFromClipboard, readPastedImage, type PastedImage, type PastedPayload } from "./pastedImage";
export { usePasteImage, pasteTargetFor, type PasteImageHandlers } from "./usePasteImage";
export { useEscapeToClose } from "./useEscapeToClose";
export { menuChoices, useMenuFocus } from "./useMenuFocus";
export { installFocusRescue } from "./focus-rescue";
export { QueryError } from "./QueryError";
export { missingRequired, fieldDefaults, type RequiredLike } from "./required-fields";
export type { PlatformWire, PlatformWireInput } from "./types";
export type { AddressSuggestionsBody, FieldValuesUsedBody, UsedValueBody } from "./types";
export { noteWorkspaceWrite, withoutDeletionToasts, subscribeWorkspaceWrite, subscribeDeletedRecord, refreshStockViews, refreshContainerCounts, carriesAContainerCount, refreshStockThresholds, carriesAStockThreshold, RECORD_HISTORY_KEY, STOCK_VIEW_KEYS, STOCK_LIST_KEYS, type WorkspaceWriteListener } from "./workspace-writes";
export { pastedListProps } from "./pasted-list";
export { noteSavedEdit, savedEditOf, subscribeSavedEdit, UNDO_OF_AN_EDIT_HEADER, UNDO_SHOWN_HERE_HEADER, type SavedEdit } from "./saved-edit-undo";
export { ChoiceCombobox, matchChoice, orderChoices, type ChoiceComboboxProps, type ChoiceDetail, type ChoiceOption } from "./ChoiceCombobox";
export { NfcTags, type NfcTarget } from "./NfcTags";
export { StationTagWriter, type StationTagClient } from "./StationTagWriter";
export { isWebNfcAvailable, createNfcReader, nfcLabelMessage, nfcUrl, nfcFailure, type NfcReader, type NfcRecord } from "./nfc";
export { ChoiceField, detailOptions, type ChoiceFieldProps, type ChoiceFieldDef } from "./ChoiceField";
export { UsedValueInput, type UsedValueInputProps } from "./UsedValueInput";

export { BulkSetField } from "./BulkSetField";
export type { BulkFieldOption } from "./types";

export { MoneyCurrencyProvider, useMoneyCurrency, CurrencyPicker } from "./MoneyCurrency";

export { MoneyTotalNotice } from "./MoneyTotalNotice";

export { NewItemMenu, NewFromTemplateButton, type TemplateCreateArgs } from "./NewItemMenu";

export { ActionDescription, firstActionSentence } from "./ActionDescription";
export { NumberField, readNumber, typingLocale, type NumberFieldProps } from "./NumberField";
export { NumberInput, type NumberInputEvent, type NumberInputProps } from "./NumberInput";

export { SendRecords } from "./SendRecords";
export type { WorkspaceSendRequest, WorkspaceSendPreview, WorkspaceSendTargets } from "./SendRecords";
export { SendPreviewCards } from "./SendPreviewCards";
export type { SendFileExportPreview } from "./SendRecords";
export { BarcodeFill, type BarcodeCaptureProps } from "./BarcodeFill";
export { barcodeField, barcodeFills, type BarcodeFillField, type BarcodeLookup } from "./barcode-fill";
export { useNewRecordBarcode } from "./useNewRecordBarcode";
export { WorkspaceLink, useWorkspaceTarget, workspaceTarget, type WorkspaceTarget } from "./WorkspaceLink";
export { useScrollToHash } from "./useScrollToHash";
export { raisePersonalDocument, clearPersonalDocument, nextPersonalDocument, subscribePersonalDocument, type RaisedPersonalDocument } from "./personal-documents";
export { useStationWakeLock } from "./station-wake-lock";

export { ConnectCobblr } from "./ConnectCobblr";
export type { OwnConnections } from "./ConnectCobblr";
export { GUEST_NOT_SHARED, SUPPORT_READ_ONLY, makesBackgroundWrites, mayRead, refusedForGuest, refusedForSupportSession, rememberRole, roleIn, workspaceFetch } from "./acting-role";
export { VIEW_KEY_HEADER, configureViewKey, installViewKey, isWorkspaceCall, withViewKey } from "./view-key";
export { PRIMED_FOR_MS, clearPrimedReads, holdPrimedReads, primeReads, primeTicket, primedRead, releasePrimedReads, resetPrimedReads } from "./primed-reads";
export { resetSharedReads, sharedRead } from "./shared-reads";
export { ASKS_NOW_HEADER, IDEMPOTENCY_KEY, asAPersonsWrite, browserOffline, forgetWaitingWrites, keepWaitingWrite, keptByThisPage, keptWaitingWrites, keptEditedFrom, landedWrite, madeByAMutation, madeByAPerson, sendWaitingWrites, sendingFailed, sendingWaits, subscribeWaitingWrites, waitingCreates, waitingWriteCount, waitingWritesToSend, withWaitingWrites, type SendOutcome, type WaitingWrite } from "./waiting-writes";
export { StatusRow, type StatusRowProps } from "./StatusRow";
export { SectionHead, type SectionHeadProps } from "./SectionHead";
export { configureProductName, productName } from "./product-name";
export { beginWrite, isAWrite, outcomeOf, resetWriteIdentities, type WriteOutcome } from "./write-identity";
export { isKeptOffline, KEPT_OFFLINE, KEPT_SENTENCE, networkFailureMessage, OFFLINE_SENTENCE, KEPT_SIGNED_OUT_SENTENCE } from "./network-failure";
export { CreateDraftNote, draftKey, forgetCreateDrafts, useCreateDraft, type CreateDraft, type DraftValues } from "./useCreateDraft";
export { useListSearch } from "./useListSearch";
export { forgetPhoto, keepPhoto, keptDoor, keptPhotos, lostConnection, type KeptDoor, type KeptPhoto } from "./kept-photos";
export { deviceKeeper, keeperKey, keeperOwner, type KeeperOwner, OWN_ACCOUNT } from "./device-keeper";
export { KeptPhotoNote, keptPhotoDoor, newKeptPhotoKey, useKeptPhotos, type KeptPhotoState } from "./useKeptPhoto";
export { NearSpellings, nearSpellings } from "./NearSpellings";
export { WhichCustomer } from "./WhichCustomer";
export { PrintFormButton, printHtmlPage } from "./PrintFormButton";
export { ScanBox, onlyMatch, type ScanAnswer } from "./ScanBox";
export { RecordActionItem } from "./RecordActionContributions";
