export type Locale = "zh-CN" | "en";

export function readInitialLocale(): Locale {
  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem("plexus.locale");
      if (saved === "en" || saved === "zh-CN") return saved;
    } catch {
      // Ignore storage access restriction.
    }
  }
  return "zh-CN";
}

export function persistLocale(locale: Locale): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem("plexus.locale", locale);
  } catch {
    // Ignore storage access restriction.
  }
}

export interface PlexusMessages {
  app: {
    brand: string;
    liveBus: string;
    connecting: string;
    seqLabel: string;
    tokenPlaceholder: string;
    connectBtn: string;
    refreshBtn: string;
    newWorkflowBtn: string;
    createMenuWorkflow: string;
    createMenuSession: string;
    createMenuGroup: string;
    createMenuKanban: string;
    createMenuTeam: string;
    runningSessionsLabel: string;
    runningSessionsTitle: string;
    createKanbanModalTitle: string;
    createTeamModalTitle: string;
    statusRunning: string;
    statusTokens: string;
    statusProviders: string;
    statusAdapters: string;
    toggleSidebar: string;
    toggleRightPane: string;
    navBack: string;
    navForward: string;
    splitPaneTitle: string;
    recentRuns: string;
    collapse: string;
    expand: string;
    settings: string;
    expandPaneWidth: string;
    restorePaneWidth: string;
    splitterTooltip: string;
    viewportResizeLabel: string;
    viewportResizeHint: string;
    projectAll: string;
    filterByProject: string;
    searchRunsPlaceholder: string;
    rename: string;
    renamePlaceholder: string;
    copyRunId: string;
    runIdCopied: string;
    openCanvas: string;
    updatedLabel: string;
    modelLabel: string;
    sessionIdLabel: string;
    dragReorderHint: string;
    contextMenuHint: string;
    groupAssign: string;
    ungrouped: string;
    groupPlaceholder: string;
    justNow: string;
    minutesAgo: string;
    hoursAgo: string;
    daysAgo: string;
    switchModelTitle: string;
    switchModelTargetLabel: string;
    switchModelRuntimeLabel: string;
    switchModelModelLabel: string;
    switchModelEffortLabel: string;
    switchModelEffortDefault: string;
    switchModelRefresh: string;
    switchModelNoModels: string;
    switchModelUnavailable: string;
    switchModelDefaultBadge: string;
    switchModelDefaultRuntime: string;
    switchModelCurrentPrefix: string;
    switchModelPreviewLabel: string;
    switchModelRunningWarning: string;
    switchModelConfirm: string;
    switchModelConfirmIdle: string;
    saveTemplateTitle: string;
    templateNameLabel: string;
    templateScopeProject: string;
    templateScopeGlobal: string;
    templateDescLabel: string;
    templateOverwriteLabel: string;
    saveTemplateBtn: string;
    tabs: {
      workflow: string;
      inbox: string;
      kanban: string;
      groups: string;
      teamwork: string;
      sessions: string;
      providers: string;
      settings: string;
    };
  };
  workflow: {
    statusLabel: Record<"pending" | "running" | "waiting" | "completed" | "errored" | "stopped", string>;
    defaultTitle: string;
    phasesUnit: string;
    holesUnit: string;
    subagentsUnit: string;
    stepsUnit: string;
    moreActorsLabel: string;
    configBtn: string;
    pauseBtn: string;
    confirmPauseBtn: string;
    cancelPauseBtn: string;
    pauseArmHint: string;
    resumeBtn: string;
    pauseDisabledHint: string;
    resumeDisabledHint: string;
    resumeFromErrorHint: string;
    amendBtn: string;
    deleteBtn: string;
    confirmDeleteBtn: string;
    stopAndDeleteBtn: string;
    cancelDeleteBtn: string;
    expandPaneBtn: string;
    tabProgress: string;
    tabTranscript: string;
    tabWorkspace: string;
    readsUnit: string;
    script: {
      eyebrow: string;
      notStartedTitle: string;
      notStartedBody: string;
      phasesCount: string;
      phasesCountOne: string;
      stepsCount: string;
      stepsCountOne: string;
      verbRead: string;
      verbSearched: string;
      verbRan: string;
      verbRunning: string;
      verbStep: string;
      searchIn: string;
      startedAgo: string;
      now: string;
      exitCodePrefix: string;
      timedOut: string;
      failedStatus: string;
      replayed: string;
      replayedHint: string;
      resultFiles: string;
      resultMatches: string;
      resultLines: string;
      resultEmpty: string;
      resultLoading: string;
      resultLoadFailed: string;
      resultTruncated: string;
      resultMore: string;
      resultNoOutput: string;
      stderrLabel: string;
      argsTruncated: string;
      listTruncated: string;
      unavailable: string;
      loadFailed: string;
      copyBtn: string;
      copiedBtn: string;
      openAtPhase: string;
    };
    maxConcurrency: string;
    adjustedFrom: string;
    subagentPrefix: string;
    workingSubagents: string;
    artifactsUnit: string;
    tasksUnit: string;
    turnToolLabel: string;
    turnToolsSummary: string;
    turnOnlyLabel: string;
    truncatedGraphNotice: string;
    sessionBtn: string;
    cachedBadge: string;
    cachedSessionArchivedHint: string;
    holeHoverPrefix: string;
    holeHoverSuffix: string;
    waitingReviewTitle: string;
    waitingAgentBriefBadge: string;
    briefReadyBadge: string;
    waitingAgentBriefNotice: string;
    briefReadyNotice: string;
    openNeedsYouBtn: string;
    nudgeMainAgentBtn: string;
    holeNudgeSent: string;
    developerOptionsToggle: string;
    internalPromptLabel: string;
    holeIdLabel: string;
    fillHoleBtn: string;
    fillHolePlaceholder: string;
    holeDecisionLabel: string;
    holeDecisionPlaceholder: string;
    sendHoleDecisionBtn: string;
    holeDecisionSent: string;
    providerPausedTitle: string;
    resumeRetryBtn: string;
    sessionNotFoundPausedTitle: string;
    sessionNotFoundPausedDesc: string;
    sessionNotFoundResetBtn: string;
    sessionNotFoundResettingBtn: string;
    sessionNotFoundCheckpointReadyTitle: string;
    sessionNotFoundResetSuccessNotice: string;
    escalationTitle: string;
    escalationPlaceholder: string;
    replyEscalationBtn: string;
    dismissEscalationBtn: string;
    amendSectionTitle: string;
    launchAmendedBtn: string;
    artifactsDockTitle: string;
    emptyRunHint: string;
    quickLauncherTitle: string;
    quickLaunchBtn: string;
    quickScriptPlaceholder: string;
    defaultModelOption: string;
    defaultConcurrencyLabel: string;
    configPopoverTitle: string;
    subagentModelLabel: string;
    subagentModelScopeHint: string;
    concurrencyRangeHint: string;
    settingsReadonlyHint: string;
    scriptSessionDefault: string;
    applyBtn: string;
    decreaseLiveConcurrency: string;
    increaseLiveConcurrency: string;
    confirmDialogTitle: string;
    stagesUnit: string;
    executionPlan: string;
    actorsUnit: string;
    modelPolicyLabel: string;
    policyUnset: string;
    policyPreset: string;
    policyCustom: string;
    customModelPlaceholder: string;
    defaultParallelHint: string;
    explicitBindings: string;
    authorizedCommands: string;
    declaredArtifacts: string;
    cancelBtn: string;
    approveAndRunBtn: string;
    decreaseConcurrency: string;
    increaseConcurrency: string;
    completionTitle: string;
    metricSteps: string;
    metricTokens: string;
    metricSubagents: string;
    metricDuration: string;
    reportsTitle: string;
    artifactBadge: string;
    hubTitle: string;
    hubCountUnit: string;
    hubEmpty: string;
    prepareLaunchBtn: string;
    worldObsTitle: string;
    worldObsEmpty: string;
    streamedReportsTitle: string;
    sourceScriptTitle: string;
    noReportContent: string;
    kpiRuns: string;
    kpiRunning: string;
    kpiSubagents: string;
    kpiTokens: string;
    subViewOverview: string;
    subViewCanvas: string;
    subViewTemplates: string;
    noRunCanvasTitle: string;
    noRunCanvasHint: string;
    goOverviewBtn: string;
    goTemplatesBtn: string;
    saveAsTemplateBtn: string;
    switchActorModelBtn: string;
    reportsFallbackCardTitle: string;
    emptyArtifactsAndReports: string;
    artifactLoading: string;
    artifactLoadFailed: string;
    artifactEmpty: string;
    filterScopeAll: string;
    filterScopeProject: string;
    filterScopeGlobal: string;
    createTemplateBtn: string;
    deleteTemplateBtn: string;
    confirmDeleteTemplate: string;
    viewFullReportsBtn: string;
    expandItemBtn: string;
    collapseItemBtn: string;
    templateRequiredError: string;
    ownerLeadLabel: string;
    ownerUnboundLabel: string;
    ownerSwitchBtn: string;
    ownerModalTitle: string;
    ownerModalSubtitle: string;
    ownerRefreshBtn: string;
    ownerSearchPlaceholder: string;
    ownerScopeAllDirs: string;
    ownerScopeCurrentDir: string;
    ownerExpandAllFolders: string;
    ownerCollapseAllFolders: string;
    ownerDirectoryAllOption: string;
    ownerFilterAll: string;
    ownerBridgeOnline: string;
    ownerBridgeOffline: string;
    ownerBridgeInstancesSuffix: string;
    ownerDiscoveredSessionsLabel: string;
    ownerLoadingSessions: string;
    ownerNoDiscoveredSessions: string;
    ownerSameCwdBadge: string;
    ownerEmptyDetailHint: string;
    ownerDetailProjectLabel: string;
    ownerDetailCwdLabel: string;
    ownerDetailHostLabel: string;
    ownerDetailReachabilityLabel: string;
    ownerDetailModelLabel: string;
    ownerDetailSessionIdLabel: string;
    ownerDetailSafetyLabel: string;
    ownerDetailSafetyValue: string;
    ownerReachabilityConfirmed: string;
    ownerReachabilityUnverified: string;
    ownerReachabilityOffline: string;
    ownerPreviewFirstPrompt: string;
    ownerPreviewLastReply: string;
    ownerPreviewOnDemandTag: string;
    ownerPreviewLoading: string;
    ownerPreviewUnavailable: string;
    ownerPreviewError: string;
    ownerHostReadErrorHint: string;
    ownerCountUnit: string;
    ownerTurnsUnit: string;
    ownerOtherDirectoryGroup: string;
    ownerSelectedHint: string;
    ownerManualSectionTitle: string;
    ownerHostLabel: string;
    ownerSessionIdLabel: string;
    ownerSessionIdPlaceholder: string;
    ownerLabelInput: string;
    ownerLabelPlaceholder: string;
    ownerOfflineQueueHint: string;
    ownerReplayPendingLabel: string;
    ownerNotifyNewLabel: string;
    ownerConfirmBtn: string;
    ownerSavingBtn: string;
    ownerSessionRequiredError: string;
    ownerReboundNotice: string;
    ownerWakeupDelivered: string;
    ownerWakeupRetrying: string;
    ownerWakeupPending: string;
    ownerWakeupTargetMissing: string;
    ownerWakeupDeadLetter: string;
    ownerWakeupUnresolved: string;
    ownerWakeupFailedHint: string;
    ownerTerminalReadonlyHint: string;
  };
  kanban: {
    title: string;
    noBoard: string;
    cardsUnit: string;
    newCardPlaceholder: string;
    scopePlaceholder: string;
    modelPlaceholder: string;
    addCardBtn: string;
    newBoardPlaceholder: string;
    createBoardBtn: string;
    workspacePrefix: string;
    acPrefix: string;
    acSuffix: string;
    leasePrefix: string;
    claimBtn: string;
    sendToReviewBtn: string;
    approveDoneBtn: string;
    sessionBtn: string;
    dispatchToMemberLabel: string;
    dispatchBtn: string;
    renameBoardAction: string;
    deleteBoardAction: string;
    confirmDeleteBoardBtn: string;
    copyBoardId: string;
    copiedBoardId: string;
    boardRenamedNotice: string;
    boardDeletedNotice: string;
  };
  group: {
    title: string;
    newGroupBtn: string;
    emptyTitle: string;
    emptyHint: string;
    createModalTitle: string;
    addMembersModalTitle: string;
    nativeOnlyBanner: string;
    unrestrictedBadge: string;
    groupNameLabel: string;
    groupNamePlaceholder: string;
    cwdLabel: string;
    boardBindLabel: string;
    boardAutoCreate: string;
    discoverSearchPlaceholder: string;
    discoverRefreshBtn: string;
    discoverLoading: string;
    discoverEmpty: string;
    harnessFilterAll: string;
    selectedCountLabel: string;
    aliasPlaceholder: string;
    rolePlaceholder: string;
    alreadyJoinedBadge: string;
    createConfirmBtn: string;
    addConfirmBtn: string;
    membersUnit: string;
    addMemberBtn: string;
    pauseBtn: string;
    resumeBtn: string;
    pausedBadge: string;
    cooldownBadge: string;
    resetCooldownBtn: string;
    renameAction: string;
    deleteAction: string;
    confirmDeleteHint: string;
    channelsTitle: string;
    addChannelBtn: string;
    channelNamePlaceholder: string;
    channelTopicPlaceholder: string;
    archiveChannelBtn: string;
    archivedBadge: string;
    composerPlaceholder: string;
    composerPausedHint: string;
    sendBtn: string;
    mentionAllLabel: string;
    mentionAllDesc: string;
    mentionChannelDesc: string;
    emptyMessagesHint: string;
    streamingLabel: string;
    dockKanbanTab: string;
    dockMembersTab: string;
    dockGuardTab: string;
    toggleDockTooltip: string;
    openSessionBtn: string;
    renameMemberBtn: string;
    renameMemberPlaceholder: string;
    renameMemberRolePlaceholder: string;
    renameMemberSaveBtn: string;
    renameMemberCancelBtn: string;
    renameMemberInvalidError: string;
    renameMemberDuplicateError: string;
    removeMemberBtn: string;
    removeMemberHint: string;
    nativeSessionIdLabel: string;
    memberStates: Record<"waiting" | "working" | "stopped" | "paused" | "removed", string>;
    loopGuardTitle: string;
    loopGuardDesc: string;
    loopGuardEnabled: string;
    loopGuardMaxEvents: string;
    loopGuardWindowSec: string;
    loopGuardCooldownSec: string;
    loopGuardSaveBtn: string;
    loopGuardSaved: string;
    dispatchCardSuccess: string;
  };
  teamwork: {
    title: string;
    emptyHint: string;
    newTeamPlaceholder: string;
    startTeamBtn: string;
    specBadges: Record<"openspec" | "markdown" | "none", string>;
    openspecChangePrefix: string;
    markdownDocPrefix: string;
    advanceToPrefix: string;
    loopBackPrefix: string;
    delegateWorkflowBtn: string;
    dispatchKanbanBtn: string;
    stagePipeline: string;
    roleRoster: string;
    verificationGates: string;
    passed: string;
    pending: string;
    verifierPrefix: string;
    sessionBtn: string;
    renameTeamAction: string;
    deleteTeamAction: string;
    confirmDeleteTeamBtn: string;
    copyTeamId: string;
    copiedTeamId: string;
    teamRenamedNotice: string;
    teamDeletedNotice: string;
  };
  sessions: {
    title: string;
    subtitle: string;
    emptyHint: string;
    openNativeBtn: string;
    cancelBtn: string;
    liveOutput: string;
    awaitingStream: string;
    peerMessages: string;
    messagePlaceholder: string;
    sendBtn: string;
    switchModelBtn: string;
    thinkingTitle: string;
    toolsTitle: string;
    argsLabel: string;
    outputLabel: string;
    errorLabel: string;
    usageInput: string;
    usageOutput: string;
    usageCached: string;
    usageTotal: string;
    attachImageBtn: string;
    attachFileBtn: string;
    skillsBtn: string;
    skillsEmpty: string;
    steerLabel: string;
    copyCodeBtn: string;
    copiedCodeBtn: string;
    composerHint: string;
    roleLabel: string;
    runningStatus: string;
    idleStatus: string;
    completedStatus: string;
    failedStatus: string;
    cancelledStatus: string;
    waitingStatus: string;
    removeAttachment: string;
    expandPrompt: string;
    collapsePrompt: string;
    scrollToBottom: string;
    retryBadgePrefix: string;
    searchPlaceholder: string;
    filterAll: string;
    openingNative: string;
    closeLightbox: string;
    usageSummaryTitle: string;
    usageThought: string;
    reorderHint: string;
    openedNativeExact: string;
    openedNativeCopiedHint: string;
    openedNativeWindow: string;
    deleteBtn: string;
    confirmDeleteBtn: string;
    stopAndDeleteBtn: string;
    copySessionId: string;
    copiedSessionId: string;
    deletedNotice: string;
    newSessionBtn: string;
    newSessionTitle: string;
    sessionNameLabel: string;
    sessionNamePlaceholder: string;
    sessionCwdLabel: string;
    sessionSystemPromptLabel: string;
    createSessionBtn: string;
    renameBtn: string;
    branchBtn: string;
    branchFromTurnBtn: string;
    branchHereBtn: string;
    confirmBranchHereBtn: string;
    cancelBranchHereBtn: string;
    duplicateBtn: string;
    createdNotice: string;
    renamedNotice: string;
    branchedNotice: string;
    duplicatedNotice: string;
    runningCountLabel: string;
    workflowOwnedBadge: string;
    workflowOwnedHint: string;
    workflowComposerLocked: string;
    openWorkflowBtn: string;
    resumeWorkflowBtn: string;
    duplicateStandaloneBtn: string;
    groupManagedBadge: string;
    groupManagedHint: string;
    bridgeSubagentBadge: string;
    subagentCountBadge: string;
    expandSubagents: string;
    collapseSubagents: string;
  };
  providers: {
    title: string;
    kpiRuntimes: string;
    kpiProviders: string;
    kpiMcp: string;
    runtimesTitle: string;
    adaptersTitle: string;
    gatewayLabel: string;
    noAdapters: string;
    noHarnesses: string;
    addHarnessTitle: string;
    editHarnessTitle: string;
    ready: string;
    standby: string;
    colHarness: string;
    colId: string;
    colTier: string;
    colStatus: string;
    colTransport: string;
    colCommand: string;
    colInjection: string;
    colRuntimeType: string;
    hostManagedBadge: string;
    defaultBadge: string;
    enabledBadge: string;
    disabledBadge: string;
    transportAcp: string;
    transportZcodeAppServer: string;
    transportClaudeStreamJson: string;
    transportCodexAppServer: string;
    transportHostPull: string;
    fieldTransport: string;
    fieldCommand: string;
    fieldArgs: string;
    fieldModelInjection: string;
    injectionNone: string;
    injectionOpenAi: string;
    injectionAnthropic: string;
    injectionGemini: string;
    fieldBaseUrlEnv: string;
    fieldApiKeyEnv: string;
    fieldModelEnv: string;
    fieldEnabled: string;
    fieldPermissionPolicy: string;
    policyAutoEdit: string;
    policyAsk: string;
    policyFullAuto: string;
    policyReadOnly: string;
    fieldAdvertiseFsWrite: string;
    fieldInjectMcp: string;
    fieldDefaultExternal: string;
    probeBtn: string;
    probingLabel: string;
    probeOk: string;
    probeFail: string;
    cancelBtn: string;
    mcpTitle: string;
    mcpRescanBtn: string;
    mcpScanningLabel: string;
    mcpEmpty: string;
    mcpSourceCol: string;
    mcpCommandCol: string;
    mcpRedactedSuffix: string;
    providersTitle: string;
    noProviders: string;
    deleteBtn: string;
    editBtn: string;
    cancelEditBtn: string;
    colName: string;
    colProtocol: string;
    colModel: string;
    colEndpoint: string;
    colActions: string;
    formTitle: string;
    editFormTitle: string;
    keepApiKeyHint: string;
    fieldId: string;
    fieldName: string;
    fieldProtocol: string;
    fieldBaseUrl: string;
    fieldModel: string;
    fieldKeyEnv: string;
    fieldApiKey: string;
    idPlaceholder: string;
    namePlaceholder: string;
    baseUrlPlaceholder: string;
    modelPlaceholder: string;
    keyEnvPlaceholder: string;
    apiKeyPlaceholder: string;
    saveBtn: string;
    routingTitle: string;
    routingModeLabel: string;
    routingModeNative: string;
    routingModeDefault: string;
    routingModeOnly: string;
    routingModeNativeDesc: string;
    routingModeDefaultDesc: string;
    routingModeOnlyDesc: string;
    routingTargetUnset: string;
    routingTierLabel: string;
    routingTierRead: string;
    routingTierWork: string;
    routingTierFull: string;
    routingStrictLabel: string;
    routingExemptLabel: string;
    routingSaveBtn: string;
    routingSavedNote: string;
    routingInvalidError: string;
    routingSyncTitle: string;
    routingSyncBtn: string;
    routingDisableBtn: string;
    routingSyncedBadge: string;
    routingUnsyncedBadge: string;
    routingNotDetectedBadge: string;
    modelsSectionTitle: string;
    addModelBtn: string;
    configureModelBtn: string;
    configureDefaultModelBtn: string;
    setDefaultModelBtn: string;
    defaultModelBadge: string;
    modelConfigEditTitle: string;
    modelConfigAddTitle: string;
    modelEnabledLabel: string;
    modelSetDefaultLabel: string;
    modelIdLabel: string;
    modelIdPlaceholder: string;
    modelContextWindowLabel: string;
    modelContextWindowHint: string;
    modelMaxOutputLabel: string;
    modelMaxOutputHint: string;
    modelAdvancedTitle: string;
    modelInputTypesLabel: string;
    modelInputTypesHint: string;
    modelInputText: string;
    modelInputImage: string;
    modelInputVideo: string;
    modelInputPdf: string;
    modelCapabilitiesLabel: string;
    modelCapabilitiesHint: string;
    modelCapStructuredOutput: string;
    modelCapNativeWebSearch: string;
    modelCapMidSystem: string;
    modelReasoningLevelsLabel: string;
    modelReasoningLevelsHint: string;
    modelAddReasoningBtn: string;
    modelReasoningPlaceholder: string;
    modelReasoningEmptyHint: string;
    modelReasoningMappingLabel: string;
    modelReasoningMappingHint: string;
    modelFormatJsonBtn: string;
    modelInsertTemplateBtn: string;
    modelResetFormBtn: string;
    modelIdRequiredError: string;
    modelIdDuplicateError: string;
    modelPositiveIntError: string;
    modelReasoningTokenError: string;
    modelMappingJsonError: string;
    modelCtxShort: string;
    modelOutShort: string;
    modelReasoningCountSuffix: string;
  };
  settings: {
    title: string;
    appearanceTitle: string;
    themeLabel: string;
    themeSlate: string;
    themeObsidian: string;
    themeLight: string;
    motionLabel: string;
    motionFull: string;
    motionFullDesc: string;
    motionSubtle: string;
    motionSubtleDesc: string;
    motionReduced: string;
    motionReducedDesc: string;
    densityLabel: string;
    densityComfortable: string;
    densityCompact: string;
    languageTitle: string;
    zhCN: string;
    enUS: string;
    handoffTitle: string;
    handoffModeLabel: string;
    handoffModeRatio: string;
    handoffModeFixed: string;
    handoffModeUnlimited: string;
    handoffRatioLabel: string;
    handoffMaxTokensLabel: string;
    handoffSaveBtn: string;
    handoffSavedNote: string;
    handoffInvalidError: string;
    runtimeLimitsTitle: string;
    bridgeMaxConcurrentLabel: string;
    bridgeMaxActiveLabel: string;
    bridgeDefaultTimeoutLabel: string;
    gatewayFirstByteTimeoutLabel: string;
    gatewayStreamIdleTimeoutLabel: string;
    gatewayNonStreamTimeoutLabel: string;
    runtimeUnlimitedHint: string;
    runtimeSaveBtn: string;
    runtimeSavedNote: string;
    runtimeInvalidError: string;
    layoutTitle: string;
    resetLayoutDesc: string;
    resetLayoutBtn: string;
  };
  inbox: {
    title: string;
    queueLabel: string;
    emptyHint: string;
    shortcutsHint: string;
    shortcutNav: string;
    shortcutPick: string;
    shortcutSubmit: string;
    resolvedTitle: string;
    submitBtn: string;
    cancelBtn: string;
    reasonPlaceholder: string;
    answerPlaceholder: string;
    requireReasonHint: string;
    approvalShelveHint: string;
    newApprovalNotice: string;
    goToInboxBtn: string;
    dismissNoticeBtn: string;
    viewScriptToggle: string;
    hideScriptToggle: string;
    rejectReasonPlaceholder: string;
    kindLabels: {
      workflow_approval: string;
      acp_permission: string;
      user_input: string;
      workflow_ask: string;
      workflow_hole: string;
      broker_escalation: string;
      teamwork_gate: string;
    };
    otherAnswerPlaceholder: string;
    secretAnswerPlaceholder: string;
    multiSelectHint: string;
    answerAllQuestionsHint: string;
    awaitingAgentBriefBadge: string;
    agentHandlingBadge: string;
    briefReadyBadge: string;
    awaitingAgentBriefHint: string;
    agentHandlingHint: string;
    nudgeMainAgentBtn: string;
    nudgeSentHint: string;
    technicalDetailsToggle: string;
    sentAtLabel: string;
    resolvedAtLabel: string;
    durationLabel: string;
    sourceWorkflowLabel: string;
    sourceActorLabel: string;
    responderLabel: string;
    responderYou: string;
    responderAgent: string;
    responderSystem: string;
    promptLabel: string;
    decisionLabel: string;
    openWorkflowBtn: string;
    openSessionBtn: string;
    justNow: string;
    minutesAgo: string;
    hoursAgo: string;
    daysAgo: string;
    statusLabels: {
      pending: string;
      escalated: string;
      answered: string;
      cancelled: string;
      expired: string;
    };
  };
}

const ZH_CN: PlexusMessages = {
  app: {
    brand: "Plexus",
    liveBus: "已连接",
    connecting: "连接中",
    seqLabel: "事件",
    tokenPlaceholder: "输入访问令牌",
    connectBtn: "连接",
    refreshBtn: "刷新",
    newWorkflowBtn: "新建",
    createMenuWorkflow: "新建工作流",
    createMenuSession: "新建会话",
    createMenuGroup: "新建群组",
    createMenuKanban: "新建看板",
    createMenuTeam: "新建团队",
    runningSessionsLabel: "{count} 运行中会话",
    runningSessionsTitle: "查看正在运行的会话",
    createKanbanModalTitle: "新建看板",
    createTeamModalTitle: "新建团队任务",
    statusRunning: "运行中",
    statusTokens: "Tokens",
    statusProviders: "提供方",
    statusAdapters: "运行时",
    toggleSidebar: "切换侧栏",
    toggleRightPane: "切换分栏",
    navBack: "后退",
    navForward: "前进",
    splitPaneTitle: "详情分栏",
    recentRuns: "近期运行",
    collapse: "收起",
    expand: "展开",
    settings: "设置",
    expandPaneWidth: "加宽分栏",
    restorePaneWidth: "还原分栏",
    splitterTooltip: "拖拽调整宽度，双击恢复默认",
    viewportResizeLabel: "拖拽调整展示区大小",
    viewportResizeHint: "拖拽右上角条纹三角调整大小，双击恢复默认",
    projectAll: "全部项目",
    filterByProject: "按项目筛选",
    searchRunsPlaceholder: "搜索工作流名称、路径或 ID...",
    rename: "重命名",
    renamePlaceholder: "输入新名称...",
    copyRunId: "复制运行 ID",
    runIdCopied: "已复制运行 ID",
    openCanvas: "打开运行画布",
    updatedLabel: "更新",
    modelLabel: "模型",
    sessionIdLabel: "会话 ID",
    dragReorderHint: "拖拽可调整顺序或拖至分组标题归组",
    contextMenuHint: "右键打开更多操作",
    groupAssign: "分组",
    ungrouped: "默认分组",
    groupPlaceholder: "输入分组名（留空取消分组）",
    justNow: "刚刚",
    minutesAgo: "{n} 分钟前",
    hoursAgo: "{n} 小时前",
    daysAgo: "{n} 天前",
    switchModelTitle: "切换模型与运行时",
    switchModelTargetLabel: "目标模型 / 运行时",
    switchModelRuntimeLabel: "目标运行时",
    switchModelModelLabel: "可用模型",
    switchModelEffortLabel: "推理强度",
    switchModelEffortDefault: "默认（不附加强度后缀）",
    switchModelRefresh: "刷新模型列表",
    switchModelNoModels: "当前运行时暂未发现可用模型，可点击刷新或勾选下方自定义",
    switchModelUnavailable: "不可用",
    switchModelDefaultBadge: "默认外部",
    switchModelDefaultRuntime: "默认外部运行时",
    switchModelCurrentPrefix: "当前",
    switchModelPreviewLabel: "目标标识",
    switchModelRunningWarning: "该代理正在执行任务。切换后会中断当前轮次并回滚本轮未提交的文件改动，随后在新模型或运行时上重新执行。",
    switchModelConfirm: "确认切换并重跑",
    switchModelConfirmIdle: "确认切换",
    saveTemplateTitle: "保存为工作流模板",
    templateNameLabel: "模板名称（不含扩展名）",
    templateScopeProject: "当前项目（.plexus/workflows）",
    templateScopeGlobal: "全局模板库（用户目录）",
    templateDescLabel: "模板说明（可选）",
    templateOverwriteLabel: "若同名模板已存在则覆盖",
    saveTemplateBtn: "保存模板",
    tabs: {
      workflow: "工作流",
      inbox: "待我处理",
      kanban: "看板",
      groups: "群组",
      teamwork: "团队",
      sessions: "会话",
      providers: "模型与运行时",
      settings: "设置",
    },
  },
  workflow: {
    statusLabel: {
      pending: "等待",
      running: "运行中",
      waiting: "等待确认",
      completed: "已完成",
      errored: "出错",
      stopped: "已暂停",
    },
    defaultTitle: "未命名工作流",
    phasesUnit: "阶段",
    holesUnit: "待填节点",
    subagentsUnit: "子代理",
    stepsUnit: "步",
    moreActorsLabel: "展开其余 {count} 个",
    configBtn: "配置",
    pauseBtn: "暂停",
    confirmPauseBtn: "确认暂停",
    cancelPauseBtn: "取消暂停",
    pauseArmHint: "点击进入暂停确认",
    resumeBtn: "继续",
    pauseDisabledHint: "当前状态不可暂停",
    resumeDisabledHint: "当前状态不可继续",
    resumeFromErrorHint: "原地继续（保留原工作流与原代理会话，从中断步骤续跑）",
    amendBtn: "修订",
    deleteBtn: "删除",
    confirmDeleteBtn: "确认删除",
    stopAndDeleteBtn: "停止并删除",
    cancelDeleteBtn: "取消",
    expandPaneBtn: "详情",
    tabProgress: "进度",
    tabTranscript: "脚本与记录",
    maxConcurrency: "最大并发数",
    adjustedFrom: "基于运行",
    subagentPrefix: "子代理",
    workingSubagents: "工作中",
    artifactsUnit: "产物",
    tasksUnit: "任务",
    turnToolLabel: "第 {turn} 轮 · {tool}",
    turnToolsSummary: "第 {turn} 轮 · {tools} 次工具调用",
    turnOnlyLabel: "第 {turn} 轮",
    truncatedGraphNotice: "工作流节点数超出静态图展示上限，后续阶段已基于实时运行状态自动补全展示。",
    sessionBtn: "会话",
    cachedBadge: "已缓存",
    cachedSessionArchivedHint: "该节点直接复用前驱运行缓存，前驱会话已在本次运行前被清理。",
    holeHoverPrefix: "待填节点",
    holeHoverSuffix: "· 由主代理补全",
    waitingReviewTitle: "等待确认",
    waitingAgentBriefBadge: "整理中",
    briefReadyBadge: "可确认",
    waitingAgentBriefNotice: "工作流已暂停，主代理正在整理当前阶段的确认说明与选项。",
    briefReadyNotice: "确认说明已就绪，请前往「待我处理」查看并选择下一步。",
    openNeedsYouBtn: "前往「待我处理」",
    nudgeMainAgentBtn: "提醒主代理",
    holeNudgeSent: "已提醒主代理，稍后将同步至「待我处理」。",
    developerOptionsToggle: "开发者选项",
    internalPromptLabel: "内部节点提示（仅代理流转用）",
    holeIdLabel: "节点标识",
    fillHoleBtn: "提交",
    fillHolePlaceholder: 'const w = agent("worker"); return await w.ask("...");',
    holeDecisionLabel: "决策说明（发给主会话）",
    holeDecisionPlaceholder: "输入决定，将推送至主会话继续执行...",
    sendHoleDecisionBtn: "发送至主会话",
    holeDecisionSent: "已推送至主会话，等待继续执行。",
    providerPausedTitle: "工作流已自动暂停（额度耗尽 / 网络中断 / 上游模型暂不可用）",
    resumeRetryBtn: "恢复并重试",
    sessionNotFoundPausedTitle: "子代理原生会话已失效，已安全暂停以保护已结算进度",
    sessionNotFoundPausedDesc:
      "该子代理的底层原生会话已不存在或跨目录迁移不可用，不能通过常规重试恢复。点击下方按钮将基于已结算检查点重建干净原生会话并继续执行。",
    sessionNotFoundResetBtn: "重置原生会话并从检查点重建",
    sessionNotFoundResettingBtn: "正在重建检查点...",
    sessionNotFoundCheckpointReadyTitle: "检查点已就绪，点击「恢复并重试」继续执行",
    sessionNotFoundResetSuccessNotice: "已基于已结算检查点重建子代理原生会话",
    escalationTitle: "待确认",
    escalationPlaceholder: "输入回复...",
    replyEscalationBtn: "回复",
    dismissEscalationBtn: "忽略",
    amendSectionTitle: "修订脚本",
    launchAmendedBtn: "运行修订版",
    artifactsDockTitle: "产物",
    emptyRunHint: "选择模板或编写脚本以启动工作流。",
    quickLauncherTitle: "新建工作流",
    quickLaunchBtn: "运行",
    quickScriptPlaceholder: 'phase("调研");\nconst w = agent("研究员");\nreturn await w.ask("分析当前工作区");',
    defaultModelOption: "使用默认模型",
    defaultConcurrencyLabel: "默认",
    configPopoverTitle: "配置运行参数",
    subagentModelLabel: "子代理模型",
    subagentModelScopeHint: "仅对后续新建且脚本未指定模型的子代理生效",
    concurrencyRangeHint: "请输入 1–1024 之间的整数",
    settingsReadonlyHint: "已完成或已被替代的工作流不可修改参数",
    scriptSessionDefault: "默认",
    applyBtn: "应用",
    decreaseLiveConcurrency: "减少并发数",
    increaseLiveConcurrency: "增加并发数",
    confirmDialogTitle: "启动工作流",
    stagesUnit: "阶段",
    executionPlan: "阶段",
    actorsUnit: "子代理",
    modelPolicyLabel: "子代理模型",
    policyUnset: "默认",
    policyPreset: "已配置模型",
    policyCustom: "自定义",
    customModelPlaceholder: "provider/model",
    defaultParallelHint: "默认并发 4",
    explicitBindings: "显式模型绑定",
    authorizedCommands: "工作区命令",
    declaredArtifacts: "产物",
    cancelBtn: "取消",
    approveAndRunBtn: "开始运行",
    decreaseConcurrency: "减少初始并发",
    increaseConcurrency: "增加初始并发",
    completionTitle: "执行结果",
    metricSteps: "步骤",
    metricTokens: "Tokens",
    metricSubagents: "子代理",
    metricDuration: "耗时",
    reportsTitle: "阶段汇报",
    artifactBadge: "产物",
    hubTitle: "模板",
    hubCountUnit: "项",
    hubEmpty: "未在工作区或全局目录找到 .dwf.ts 脚本。",
    prepareLaunchBtn: "启动",
    worldObsTitle: "命令与文件记录",
    worldObsEmpty: "暂无记录。",
    streamedReportsTitle: "阶段汇报",
    sourceScriptTitle: "脚本源码",
    noReportContent: "暂无内容。",
    kpiRuns: "工作流",
    kpiRunning: "运行中",
    kpiSubagents: "子代理",
    kpiTokens: "消耗 Tokens",
    subViewOverview: "总览列表",
    subViewCanvas: "运行画布",
    subViewTemplates: "模板库",
    noRunCanvasTitle: "尚未选中工作流",
    noRunCanvasHint: "请从总览列表选择一条运行记录，或从模板库新建工作流。",
    goOverviewBtn: "前往总览列表",
    goTemplatesBtn: "浏览模板库",
    saveAsTemplateBtn: "存为模板",
    switchActorModelBtn: "切换模型",
    reportsFallbackCardTitle: "阶段汇报汇总",
    emptyArtifactsAndReports: "暂无产物或汇报内容。",
    artifactLoading: "正在加载产物详情...",
    artifactLoadFailed: "产物详情加载失败：{error}",
    artifactEmpty: "该产物暂无数据条目。",
    filterScopeAll: "全部来源",
    filterScopeProject: "项目模板",
    filterScopeGlobal: "全局模板",
    createTemplateBtn: "新建模板",
    deleteTemplateBtn: "删除模板",
    confirmDeleteTemplate: "确认删除",
    viewFullReportsBtn: "查看汇总",
    expandItemBtn: "展开",
    collapseItemBtn: "收起",
    templateRequiredError: "请填写模板名称和工作流脚本内容",
    ownerLeadLabel: "主会话",
    ownerUnboundLabel: "未绑定",
    ownerSwitchBtn: "切换主会话",
    ownerModalTitle: "切换工作流主会话",
    ownerModalSubtitle: "直接读取在线宿主桥与本机只读历史目录，不启动 Agent，也不会修改原始会话文件。",
    ownerRefreshBtn: "刷新会话",
    ownerSearchPlaceholder: "搜索会话标题、项目、模型或工作目录...",
    ownerScopeAllDirs: "全部目录",
    ownerScopeCurrentDir: "仅当前目录",
    ownerExpandAllFolders: "全部展开",
    ownerCollapseAllFolders: "全部折叠",
    ownerDirectoryAllOption: "所有项目目录",
    ownerFilterAll: "全部",
    ownerBridgeOnline: "在线",
    ownerBridgeOffline: "离线",
    ownerBridgeInstancesSuffix: "{count} 实例",
    ownerDiscoveredSessionsLabel: "已发现的宿主会话",
    ownerLoadingSessions: "正在获取宿主会话...",
    ownerNoDiscoveredSessions: "当前筛选条件下暂无宿主会话，可放宽筛选或在右侧手动指定目标。",
    ownerSameCwdBadge: "同目录",
    ownerEmptyDetailHint: "在左侧选择一个会话以查看归属目录、唤醒通路与按需预览。",
    ownerDetailProjectLabel: "归属项目",
    ownerDetailCwdLabel: "执行目录",
    ownerDetailHostLabel: "宿主运行时",
    ownerDetailReachabilityLabel: "唤醒通路",
    ownerDetailModelLabel: "模型与轮次",
    ownerDetailSessionIdLabel: "会话标识",
    ownerDetailSafetyLabel: "安全边界",
    ownerDetailSafetyValue: "只读扫描，不修改原始会话文件",
    ownerReachabilityConfirmed: "在线 · 可直接唤醒",
    ownerReachabilityUnverified: "本地发现 · 通路待确认",
    ownerReachabilityOffline: "离线 · 仅记录绑定",
    ownerPreviewFirstPrompt: "首条提问",
    ownerPreviewLastReply: "最近回复摘要",
    ownerPreviewOnDemandTag: "按需读取 · 不落盘",
    ownerPreviewLoading: "正在按需读取会话预览...",
    ownerPreviewUnavailable: "该会话暂无可读取的正文预览。",
    ownerPreviewError: "预览读取失败：{error}",
    ownerHostReadErrorHint: "{host} 读取异常：{error}",
    ownerCountUnit: "条",
    ownerTurnsUnit: "{count} 轮",
    ownerOtherDirectoryGroup: "未标记目录",
    ownerSelectedHint: "选中左侧会话后确认，立即切换工作流主会话",
    ownerManualSectionTitle: "手动指定 / 离线目标",
    ownerHostLabel: "宿主运行时",
    ownerSessionIdLabel: "主会话 ID",
    ownerSessionIdPlaceholder: "输入 Kettu / Antigravity / Plexus 会话 ID...",
    ownerLabelInput: "显示备注（可选）",
    ownerLabelPlaceholder: "例如：Kettu 主控窗口",
    ownerOfflineQueueHint: "目标宿主桥接当前离线，保存后待送唤醒将安全保存在 Outbox 中，待该宿主上线自动补送。",
    ownerReplayPendingLabel: "立即向新主会话补发当前待处理的待填节点与求助",
    ownerNotifyNewLabel: "向新主会话发送交接摘要消息",
    ownerConfirmBtn: "确认切换",
    ownerSavingBtn: "正在切换...",
    ownerSessionRequiredError: "请指定有效的宿主运行时与主会话 ID。",
    ownerReboundNotice: "已切换工作流主会话",
    ownerWakeupDelivered: "唤醒已送达",
    ownerWakeupRetrying: "正在重试唤醒",
    ownerWakeupPending: "等待唤醒投递",
    ownerWakeupTargetMissing: "原主会话已失效",
    ownerWakeupDeadLetter: "唤醒投递失败",
    ownerWakeupUnresolved: "未绑定主会话",
    ownerWakeupFailedHint: "最近一次唤醒未能送达原主会话，请切换到活跃的主会话继续接收节点通知。",
    ownerTerminalReadonlyHint: "已完成或已被替代的工作流不可切换主会话",
    tabWorkspace: "脚本步骤",
    readsUnit: "次读取",
    script: {
      eyebrow: "WORKSPACE",
      notStartedTitle: "脚本还没执行任何步骤",
      notStartedBody: "脚本对工作区的读取、搜索与命令调用会按顺序显示在这里。",
      phasesCount: "{count} 个阶段",
      phasesCountOne: "1 个阶段",
      stepsCount: "{count} 步",
      stepsCountOne: "1 步",
      verbRead: "读取",
      verbSearched: "搜索",
      verbRan: "运行",
      verbRunning: "正在运行",
      verbStep: "步骤",
      searchIn: "于",
      startedAgo: "{ago} 前开始",
      now: "现在",
      exitCodePrefix: "退出码 {code}",
      timedOut: "超时",
      failedStatus: "失败",
      replayed: "重放",
      replayedHint: "本次续跑命中了先前的运行结果缓存",
      resultFiles: "{count} 个文件",
      resultMatches: "{count} 处命中",
      resultLines: "{count} 行",
      resultEmpty: "没有匹配。",
      resultLoading: "读取中…",
      resultLoadFailed: "结果读取失败：{error}",
      resultTruncated: "仅显示前 {shown}，完整输出总计 {total}",
      resultMore: "… 还有 {count} 条",
      resultNoOutput: "无输出。",
      stderrLabel: "stderr",
      argsTruncated: "实参在落库前被缩短过。",
      listTruncated: "只显示前 {count} 步。",
      unavailable: "当前环境不支持工作区步骤查询。",
      loadFailed: "脚本步骤读取失败：{error}",
      copyBtn: "复制",
      copiedBtn: "已复制",
      openAtPhase: "打开 {phase} 处的脚本步骤",
    },
  },
  kanban: {
    title: "看板",
    noBoard: "暂无看板",
    cardsUnit: "项",
    newCardPlaceholder: "任务标题",
    scopePlaceholder: "说明（可选）",
    modelPlaceholder: "模型（可选）",
    addCardBtn: "添加",
    newBoardPlaceholder: "新建看板名称",
    createBoardBtn: "创建",
    workspacePrefix: "工作区：",
    acPrefix: "验收：",
    acSuffix: "项",
    leasePrefix: "租约：",
    claimBtn: "认领",
    sendToReviewBtn: "提交审核",
    approveDoneBtn: "完成",
    sessionBtn: "会话",
    dispatchToMemberLabel: "派发给群成员",
    dispatchBtn: "派发",
    renameBoardAction: "重命名",
    deleteBoardAction: "删除看板",
    confirmDeleteBoardBtn: "确认删除",
    copyBoardId: "复制看板 ID",
    copiedBoardId: "已复制看板 ID",
    boardRenamedNotice: "已重命名看板",
    boardDeletedNotice: "已删除看板",
  },
  group: {
    title: "群组",
    newGroupBtn: "新建群组",
    emptyTitle: "尚未创建群组",
    emptyHint: "将不同 Agent Harness 的原生会话拉入同一群组，使用 @成员 或 @全体 实时协同，并共享任务看板派发子代理。",
    createModalTitle: "新建群组（选择原生会话）",
    addMembersModalTitle: "拉入原生会话成员",
    nativeOnlyBanner: "仅接入已有 Agent Harness 原生会话，保留其 100% 原生权限与能力；Plexus 创建的会话仅作为隔离子代理存在。",
    unrestrictedBadge: "原生权限 · 无限制",
    groupNameLabel: "群组名称",
    groupNamePlaceholder: "例如：核心架构协作组",
    cwdLabel: "工作区目录",
    boardBindLabel: "关联共享看板",
    boardAutoCreate: "自动创建专属共享看板（1:1 绑定）",
    discoverSearchPlaceholder: "搜索原生会话标题、路径、模型或 ID...",
    discoverRefreshBtn: "刷新扫描",
    discoverLoading: "正在扫描本机原生会话...",
    discoverEmpty: "未扫描到匹配的原生会话，请先在对应客户端创建会话或切换筛选条件。",
    harnessFilterAll: "全部",
    selectedCountLabel: "已选 {count} 个原生会话",
    aliasPlaceholder: "@成员别名",
    rolePlaceholder: "角色备注（可选）",
    alreadyJoinedBadge: "已在群中",
    createConfirmBtn: "创建群组",
    addConfirmBtn: "加入群聊",
    membersUnit: "名原生成员",
    addMemberBtn: "拉入原生成员",
    pauseBtn: "暂停群聊",
    resumeBtn: "恢复群聊",
    pausedBadge: "已暂停",
    cooldownBadge: "护栏冷却中",
    resetCooldownBtn: "解除冷却",
    renameAction: "重命名",
    deleteAction: "删除群组",
    confirmDeleteHint: "仅解散群组，不影响任何原生会话本体",
    channelsTitle: "频道",
    addChannelBtn: "新建频道",
    channelNamePlaceholder: "频道名（如 review）",
    channelTopicPlaceholder: "主题说明（可选）",
    archiveChannelBtn: "归档",
    archivedBadge: "已归档",
    composerPlaceholder: "输入群消息，输入 @ 选择成员/@全体/@#频道，/ 调用 Skill，支持 Ctrl+V 粘贴图片与上传文件",
    composerPausedHint: "群聊已暂停，恢复后即可继续唤醒成员。",
    sendBtn: "发送",
    mentionAllLabel: "@全体",
    mentionAllDesc: "唤醒群内全部原生会话成员",
    mentionChannelDesc: "唤醒订阅该频道的成员",
    emptyMessagesHint: "在下方输入 @成员 或 @全体 发起协作，或在右侧共享看板创建卡片并直接派发。",
    streamingLabel: "正在协作回复",
    dockKanbanTab: "共享看板",
    dockMembersTab: "原生成员",
    dockGuardTab: "护栏与频道",
    toggleDockTooltip: "切换右侧协同分栏",
    openSessionBtn: "查看会话",
    renameMemberBtn: "重命名成员",
    renameMemberPlaceholder: "新 @成员别名",
    renameMemberRolePlaceholder: "角色备注（可选，留空清除）",
    renameMemberSaveBtn: "保存",
    renameMemberCancelBtn: "取消",
    renameMemberInvalidError: "成员别名不能为空，且不可包含空格、@、# 或系统保留词（all/全体/system/user）。",
    renameMemberDuplicateError: "群内已存在同名成员别名。",
    removeMemberBtn: "移出群聊",
    removeMemberHint: "移出后不会修改或删除原生会话文件",
    nativeSessionIdLabel: "原生会话 ID",
    memberStates: {
      waiting: "待命",
      working: "执行中",
      stopped: "中断",
      paused: "已暂停",
      removed: "已移出",
    },
    loopGuardTitle: "防循环护栏",
    loopGuardDesc: "限制代理间自主互 @ 频率，防止无限对话消耗额度；你发送任意消息会自动重置冷却。",
    loopGuardEnabled: "启用防循环护栏",
    loopGuardMaxEvents: "窗口内最大自主唤醒数",
    loopGuardWindowSec: "统计时间窗口（秒）",
    loopGuardCooldownSec: "触发后冷却时长（秒）",
    loopGuardSaveBtn: "保存护栏配置",
    loopGuardSaved: "护栏配置已保存",
    dispatchCardSuccess: "已将卡片派发给 @{alias}",
  },
  teamwork: {
    title: "团队",
    emptyHint: "暂无进行中的团队任务。",
    newTeamPlaceholder: "任务名称",
    startTeamBtn: "新建",
    specBadges: {
      openspec: "OpenSpec",
      markdown: "Markdown",
      none: "直接模式",
    },
    openspecChangePrefix: "OpenSpec 变更：",
    markdownDocPrefix: "规范文档：",
    advanceToPrefix: "进入 ",
    loopBackPrefix: "退回 ",
    delegateWorkflowBtn: "启动工作流",
    dispatchKanbanBtn: "创建看板",
    stagePipeline: "阶段",
    roleRoster: "成员",
    verificationGates: "检查项",
    passed: "通过",
    pending: "待检查",
    verifierPrefix: "检查者：",
    sessionBtn: "会话",
    renameTeamAction: "重命名",
    deleteTeamAction: "删除团队任务",
    confirmDeleteTeamBtn: "确认删除",
    copyTeamId: "复制团队 ID",
    copiedTeamId: "已复制团队 ID",
    teamRenamedNotice: "已重命名团队任务",
    teamDeletedNotice: "已删除团队任务",
  },
  sessions: {
    title: "会话",
    subtitle: "",
    emptyHint: "暂无会话。",
    openNativeBtn: "打开原生窗口",
    cancelBtn: "停止",
    liveOutput: "输出",
    awaitingStream: "等待输出...",
    peerMessages: "消息",
    messagePlaceholder: "输入指令或消息... 输入 / 调用 Skill，支持 Ctrl+V 粘贴图片",
    sendBtn: "发送",
    switchModelBtn: "切换模型",
    thinkingTitle: "思考过程",
    toolsTitle: "工具调用",
    argsLabel: "参数",
    outputLabel: "输出",
    errorLabel: "错误",
    usageInput: "输入",
    usageOutput: "输出",
    usageCached: "缓存",
    usageTotal: "合计",
    attachImageBtn: "图片",
    attachFileBtn: "文件",
    skillsBtn: "Skill",
    skillsEmpty: "当前工作区未发现可用 Skill",
    steerLabel: "补充引导",
    copyCodeBtn: "复制",
    copiedCodeBtn: "已复制",
    composerHint: "Enter 发送 · Shift+Enter 换行 · / 调用 Skill · Ctrl+V 粘贴图片",
    roleLabel: "角色",
    runningStatus: "运行中",
    idleStatus: "待命",
    completedStatus: "已完成",
    failedStatus: "失败",
    cancelledStatus: "已取消",
    waitingStatus: "等待输入",
    removeAttachment: "移除附件",
    expandPrompt: "展开全文",
    collapsePrompt: "收起",
    scrollToBottom: "回到底部",
    retryBadgePrefix: "重试 ×",
    searchPlaceholder: "搜索会话、模型或工作流...",
    filterAll: "全部",
    openingNative: "正在打开原生窗口...",
    closeLightbox: "关闭预览",
    usageSummaryTitle: "会话总用量（{turns} 轮）",
    usageThought: "思考",
    reorderHint: "拖拽调整会话排序 · Alt+↑/↓ 键盘排序",
    openedNativeExact: "已定位原生会话：{target}",
    openedNativeCopiedHint: "（该客户端协议仅支持唤起窗口/工作区，已自动复制会话 ID：{sessionId}）",
    openedNativeWindow: "已唤起 {harness} 原生窗口{hint}",
    deleteBtn: "删除会话",
    confirmDeleteBtn: "确认删除",
    stopAndDeleteBtn: "停止并删除",
    copySessionId: "复制会话 ID",
    copiedSessionId: "已复制会话 ID",
    deletedNotice: "已删除会话",
    newSessionBtn: "新建会话",
    newSessionTitle: "新建会话",
    sessionNameLabel: "会话名称（可选）",
    sessionNamePlaceholder: "例如：架构排查 / 代码评审",
    sessionCwdLabel: "工作目录",
    sessionSystemPromptLabel: "附加系统提示词（可选）",
    createSessionBtn: "创建会话",
    renameBtn: "重命名",
    branchBtn: "分支",
    branchFromTurnBtn: "从此分支",
    branchHereBtn: "从此分支",
    confirmBranchHereBtn: "确认分支",
    cancelBranchHereBtn: "取消",
    duplicateBtn: "复制会话",
    createdNotice: "已创建新会话",
    renamedNotice: "已重命名会话",
    branchedNotice: "已创建分支会话",
    duplicatedNotice: "已复制会话",
    runningCountLabel: "{count} 运行中",
    workflowOwnedBadge: "工作流托管会话",
    workflowOwnedHint: "此会话由工作流编排器托管，直接发送消息不会回流至工作流引擎。请在工作流中恢复或切换模型，或复制为独立会话继续对话。",
    workflowComposerLocked: "该会话由工作流托管；请点击上方「恢复工作流」或「复制为独立会话」",
    openWorkflowBtn: "打开工作流",
    resumeWorkflowBtn: "恢复工作流",
    duplicateStandaloneBtn: "复制为独立会话",
    groupManagedBadge: "群聊原生镜像",
    groupManagedHint: "此会话为群聊原生成员的只读镜像。请在对应群聊中管理成员、重命名或移除。",
    bridgeSubagentBadge: "子代理",
    subagentCountBadge: "{count} 个子会话",
    expandSubagents: "展开子会话",
    collapseSubagents: "折叠子会话",
  },
  providers: {
    title: "模型与运行时",
    kpiRuntimes: "运行时",
    kpiProviders: "模型提供方",
    kpiMcp: "宿主 MCP",
    runtimesTitle: "Agent Harness 与运行时",
    adaptersTitle: "运行时",
    gatewayLabel: "本地模型路由网关",
    noAdapters: "暂无已注册运行时。",
    noHarnesses: "尚未添加 Agent Harness。",
    addHarnessTitle: "添加 Harness",
    editHarnessTitle: "编辑 Harness",
    ready: "可用",
    standby: "待命",
    colHarness: "运行时",
    colId: "标识",
    colTier: "层级",
    colStatus: "状态",
    colTransport: "接入方式",
    colCommand: "启动命令",
    colInjection: "模型注入",
    colRuntimeType: "类型",
    hostManagedBadge: "宿主托管",
    defaultBadge: "外部模型默认",
    enabledBadge: "启用",
    disabledBadge: "停用",
    transportAcp: "ACP (stdio JSON-RPC)",
    transportZcodeAppServer: "ZCode App Server (stdio)",
    transportClaudeStreamJson: "Claude Code (stream-json)",
    transportCodexAppServer: "Codex App Server (JSON-RPC)",
    transportHostPull: "宿主 MCP 拉取桥",
    fieldTransport: "接入协议",
    fieldCommand: "可执行命令",
    fieldArgs: "命令参数（空格分隔）",
    fieldModelInjection: "外部模型环境变量注入",
    injectionNone: "不注入（用宿主自带配置）",
    injectionOpenAi: "OpenAI 兼容环境变量",
    injectionAnthropic: "Anthropic 兼容环境变量",
    injectionGemini: "Gemini 兼容环境变量",
    fieldBaseUrlEnv: "BaseURL 变量名（可选）",
    fieldApiKeyEnv: "API Key 变量名（可选）",
    fieldModelEnv: "Model 变量名（可选）",
    fieldEnabled: "启用此工具后端",
    fieldPermissionPolicy: "文件与操作权限策略",
    policyAutoEdit: "自动放行本目录文件修改（推荐）",
    policyAsk: "每次操作前询问确认",
    policyFullAuto: "全自动放行所有权限",
    policyReadOnly: "仅只读（禁止写入）",
    fieldAdvertiseFsWrite: "启用整文件覆盖写入回调（建议关闭）",
    fieldInjectMcp: "自动注入 Plexus 协作频道 (MCP)",
    fieldDefaultExternal: "设为外部模型默认执行后端",
    probeBtn: "探测",
    probingLabel: "探测中...",
    probeOk: "握手正常",
    probeFail: "探测失败",
    cancelBtn: "取消",
    mcpTitle: "宿主 MCP 服务（只读）",
    mcpRescanBtn: "重新扫描",
    mcpScanningLabel: "扫描中...",
    mcpEmpty: "未在本机宿主配置文件中检测到 MCP 服务。",
    mcpSourceCol: "来源配置",
    mcpCommandCol: "启动命令",
    mcpRedactedSuffix: "项密钥已脱敏",
    providersTitle: "模型提供方",
    noProviders: "暂无模型提供方。",
    deleteBtn: "删除",
    editBtn: "编辑",
    cancelEditBtn: "取消编辑",
    colName: "名称",
    colProtocol: "协议",
    colModel: "默认模型",
    colEndpoint: "接口地址",
    colActions: "操作",
    formTitle: "添加提供方",
    editFormTitle: "编辑提供方",
    keepApiKeyHint: "留空保留现有密钥",
    fieldId: "提供方 ID",
    fieldName: "显示名称",
    fieldProtocol: "协议",
    fieldBaseUrl: "接口地址",
    fieldModel: "默认模型",
    fieldKeyEnv: "密钥环境变量",
    fieldApiKey: "API Key",
    idPlaceholder: "ID",
    namePlaceholder: "名称（可选）",
    baseUrlPlaceholder: "https://api.example.com/v1",
    modelPlaceholder: "默认模型",
    keyEnvPlaceholder: "环境变量名（可选）",
    apiKeyPlaceholder: "直接填写密钥（可选）",
    saveBtn: "保存",
    routingTitle: "默认子代理路由",
    routingModeLabel: "路由模式",
    routingModeNative: "宿主原生",
    routingModeDefault: "默认走 Plexus",
    routingModeOnly: "仅走 Plexus",
    routingModeNativeDesc: "所有宿主保持原生子代理默认行为，不注入会话提示且不拦截原生子代理工具；显式调用 Plexus Bridge 时必须指定目标运行时或模型（不会静默回退默认目标），下方预设将继续保留供切换。",
    routingModeDefaultDesc: "通过运行时钩子生效（不修改任何 AGENTS.md）：未点名具体模型时默认派往下方子代理；点名当前宿主原生模型时放行原生，点名其他运行时或 Plexus 时走 Plexus；豁免内置工具始终走原生。",
    routingModeOnlyDesc: "通过运行时钩子生效（不修改任何 AGENTS.md）：除豁免的宿主独占内置工具外，所有子代理调用均拦截并统一经 Plexus 派发。",
    routingTargetUnset: "未选择默认子代理",
    routingTierLabel: "默认权限档位",
    routingTierRead: "只读 (read)",
    routingTierWork: "工作区读写 (work)",
    routingTierFull: "完全权限 (full)",
    routingStrictLabel: "在 Plexus 路由模式下通过 PreToolUse 钩子拦截未豁免的宿主内置子代理调用",
    routingExemptLabel: "豁免的宿主内置子代理（逗号分隔）",
    routingSaveBtn: "保存默认子代理",
    routingSavedNote: "已保存",
    routingInvalidError: "开启 Plexus 路由时请先选择或填写默认运行时与模型。",
    routingSyncTitle: "跨宿主运行时钩子同步（不修改 AGENTS.md）",
    routingSyncBtn: "同步运行时钩子",
    routingDisableBtn: "撤回托管钩子",
    routingSyncedBadge: "已同步",
    routingUnsyncedBadge: "未同步",
    routingNotDetectedBadge: "未检测到",
    modelsSectionTitle: "模型配置列表",
    addModelBtn: "添加模型",
    configureModelBtn: "编辑配置",
    configureDefaultModelBtn: "配置默认模型",
    setDefaultModelBtn: "设为默认",
    defaultModelBadge: "默认",
    modelConfigEditTitle: "编辑模型配置",
    modelConfigAddTitle: "添加模型配置",
    modelEnabledLabel: "启用此模型",
    modelSetDefaultLabel: "设为提供方默认模型",
    modelIdLabel: "模型 ID",
    modelIdPlaceholder: "例如 k3.1-pro",
    modelContextWindowLabel: "上下文窗口",
    modelContextWindowHint: "模型单次请求支持的最大上下文 Token 数；留空则沿用提供方默认或未限制。",
    modelMaxOutputLabel: "最大输出 Token",
    modelMaxOutputHint: "单次回复允许生成的最大输出 Token 数；留空则由调用方或上游默认决定。",
    modelAdvancedTitle: "高级配置",
    modelInputTypesLabel: "输入类型",
    modelInputTypesHint: "声明该模型支持的多模态输入类型；勾选「图片」会自动同步视觉能力标记。",
    modelInputText: "文本",
    modelInputImage: "图片",
    modelInputVideo: "视频",
    modelInputPdf: "PDF",
    modelCapabilitiesLabel: "模型能力",
    modelCapabilitiesHint: "声明模型支持的高级特性，供工作流与网关精准调度。",
    modelCapStructuredOutput: "结构化输出",
    modelCapNativeWebSearch: "原生联网搜索",
    modelCapMidSystem: "对话中系统消息",
    modelReasoningLevelsLabel: "推理等级（从低到高）",
    modelReasoningLevelsHint: "按从低到高排列可用推理档位，支持拖拽调整顺序或自定义档位名。",
    modelAddReasoningBtn: "添加推理等级",
    modelReasoningPlaceholder: "输入等级名（回车添加）",
    modelReasoningEmptyHint: "点击 + 添加自定义推理等级",
    modelReasoningMappingLabel: "推理参数映射",
    modelReasoningMappingHint: "声明式 JSON：支持直接模板（含 {{reasoningLevel}} 占位符）或按等级分键映射（如 {\"low\": {...}, \"max\": {...}}），由网关安全合入上游请求。",
    modelFormatJsonBtn: "格式化 JSON",
    modelInsertTemplateBtn: "插入协议模板",
    modelResetFormBtn: "重置表单",
    modelIdRequiredError: "请输入模型 ID。",
    modelIdDuplicateError: "该提供方下已存在同名模型 ID。",
    modelPositiveIntError: "上下文窗口与最大输出 Token 须为大于 0 的整数。",
    modelReasoningTokenError: "推理等级名称仅支持字母、数字及 ._- 字符。",
    modelMappingJsonError: "推理参数映射须为合法的 JSON 对象（例如 {\"output_config\": {\"effort\": \"{{reasoningLevel}}\"}}）。",
    modelCtxShort: "上下文",
    modelOutShort: "输出",
    modelReasoningCountSuffix: "档推理",
  },
  settings: {
    title: "设置",
    appearanceTitle: "外观",
    themeLabel: "色彩主题",
    themeSlate: "石板钛灰",
    themeObsidian: "深邃曜石",
    themeLight: "明净浅色",
    motionLabel: "动效档位",
    motionFull: "完整动效",
    motionFullDesc: "包含入场弹性、悬停抬升、流光与状态灯脉冲。",
    motionSubtle: "微动效",
    motionSubtleDesc: "仅保留透明度与色彩过渡，关闭位移动画与循环动效。",
    motionReduced: "无动效",
    motionReducedDesc: "关闭所有过渡与动画。",
    densityLabel: "排版密度",
    densityComfortable: "舒适",
    densityCompact: "紧凑",
    languageTitle: "界面语言",
    zhCN: "简体中文",
    enUS: "English",
    handoffTitle: "上下文交接预算",
    handoffModeLabel: "预算策略",
    handoffModeRatio: "按目标窗口比例动态计算",
    handoffModeFixed: "固定正整数上限",
    handoffModeUnlimited: "无损全量移交",
    handoffRatioLabel: "目标窗口占比（1-80%）",
    handoffMaxTokensLabel: "最大交接 Token 数",
    handoffSaveBtn: "保存交接策略",
    handoffSavedNote: "已保存",
    handoffInvalidError: "请输入大于 0 的有限正数（比例需在 1%–80% 之间，固定上限须为正整数）。",
    runtimeLimitsTitle: "子代理并发与网关超时",
    bridgeMaxConcurrentLabel: "Bridge 单调用方并发上限（排队+运行，0 = 无限制）",
    bridgeMaxActiveLabel: "Bridge 同时执行槽位上限（0 = 不限，超出自动排队）",
    bridgeDefaultTimeoutLabel: "Bridge 单轮硬超时上限（ms，0 = 无限制）",
    gatewayFirstByteTimeoutLabel: "流式首字 / 深度思考等待超时（ms，0 = 无限制）",
    gatewayStreamIdleTimeoutLabel: "流式传输中段空闲超时（ms，0 = 无限制）",
    gatewayNonStreamTimeoutLabel: "非流式响应超时（ms，0 = 无限制）",
    runtimeUnlimitedHint: "保存后立即热生效，无需重启守护进程。0 表示无限制（DSH 侧自动映射至最长安全定时器上限）。",
    runtimeSaveBtn: "保存运行时限制",
    runtimeSavedNote: "已生效",
    runtimeInvalidError: "请输入大于等于 0 的整数（并发上限不超过 1,000,000）。",
    layoutTitle: "工作区布局",
    resetLayoutDesc: "恢复默认分栏宽度，并重置所有自定义拖拽排序顺序。",
    resetLayoutBtn: "重置全部面板宽度与展开状态",
  },
  inbox: {
    title: "待我处理",
    queueLabel: "待处理队列",
    emptyHint: "当前没有待确认或待授权的请求。",
    shortcutsHint: "快捷键：J/K 切换条目，1-9 选择方案，Enter 提交确认",
    shortcutNav: "切换",
    shortcutPick: "选项",
    shortcutSubmit: "提交",
    resolvedTitle: "已处理记录",
    submitBtn: "确认提交",
    cancelBtn: "拒绝 / 取消",
    reasonPlaceholder: "填写选择原因或补充说明...",
    answerPlaceholder: "输入给代理的答复...",
    requireReasonHint: "所选方案要求填写原因说明。",
    approvalShelveHint: "可随时切换其他视图，此审批项将保留在待我处理队列中。",
    newApprovalNotice: "有新的工作流等待启动审批",
    goToInboxBtn: "前往待我处理",
    dismissNoticeBtn: "稍后处理",
    viewScriptToggle: "查看脚本源码",
    hideScriptToggle: "收起脚本源码",
    rejectReasonPlaceholder: "拒绝原因（可选）...",
    kindLabels: {
      workflow_approval: "启动审批",
      acp_permission: "权限确认",
      user_input: "结构化提问",
      workflow_ask: "流程决策",
      workflow_hole: "阶段决策",
      broker_escalation: "代理求助",
      teamwork_gate: "阶段闸口",
    },
    otherAnswerPlaceholder: "输入自定义答复（可选）...",
    secretAnswerPlaceholder: "输入敏感凭据（隐藏显示）...",
    multiSelectHint: "可多选",
    answerAllQuestionsHint: "请至少完成一项答复后再提交。",
    awaitingAgentBriefBadge: "整理中",
    agentHandlingBadge: "主代理处理中",
    briefReadyBadge: "待确认",
    awaitingAgentBriefHint: "主代理正在整理确认说明。可以稍候、点击下方提醒，或直接输入指令。",
    agentHandlingHint: "主代理正在自动处理该请求，若长时间未响应可直接在此介入处理。",
    nudgeMainAgentBtn: "提醒主代理",
    nudgeSentHint: "已提醒主代理。",
    technicalDetailsToggle: "技术详情",
    sentAtLabel: "发送于",
    resolvedAtLabel: "处理于",
    durationLabel: "耗时",
    sourceWorkflowLabel: "工作流",
    sourceActorLabel: "来源代理",
    responderLabel: "处理方",
    responderYou: "我",
    responderAgent: "主代理",
    responderSystem: "系统",
    promptLabel: "请求内容",
    decisionLabel: "处理结果",
    openWorkflowBtn: "打开工作流",
    openSessionBtn: "查看会话",
    justNow: "刚刚",
    minutesAgo: "{n} 分钟前",
    hoursAgo: "{n} 小时前",
    daysAgo: "{n} 天前",
    statusLabels: {
      pending: "等待处理",
      escalated: "已转人工",
      answered: "已答复",
      cancelled: "已拒绝",
      expired: "已过期",
    },
  },
};

const EN: PlexusMessages = {
  app: {
    brand: "Plexus",
    liveBus: "Connected",
    connecting: "Connecting",
    seqLabel: "Seq",
    tokenPlaceholder: "Access token",
    connectBtn: "Connect",
    refreshBtn: "Refresh",
    newWorkflowBtn: "New",
    createMenuWorkflow: "New Workflow",
    createMenuSession: "New Session",
    createMenuGroup: "New Group",
    createMenuKanban: "New Kanban Board",
    createMenuTeam: "New Team Run",
    runningSessionsLabel: "{count} running",
    runningSessionsTitle: "View running sessions",
    createKanbanModalTitle: "New Kanban Board",
    createTeamModalTitle: "New Team Run",
    statusRunning: "Running",
    statusTokens: "Tokens",
    statusProviders: "Providers",
    statusAdapters: "Runtimes",
    toggleSidebar: "Toggle sidebar",
    toggleRightPane: "Toggle split pane",
    navBack: "Back",
    navForward: "Forward",
    splitPaneTitle: "Inspector",
    recentRuns: "Recent",
    collapse: "Collapse",
    expand: "Expand",
    settings: "Settings",
    expandPaneWidth: "Widen pane",
    restorePaneWidth: "Restore width",
    splitterTooltip: "Drag to resize, double-click to reset",
    viewportResizeLabel: "Resize viewport",
    viewportResizeHint: "Drag top-right corner grip to resize, double-click to reset",
    projectAll: "All Projects",
    filterByProject: "Filter by project",
    searchRunsPlaceholder: "Search workflow title, path, or ID...",
    rename: "Rename",
    renamePlaceholder: "Enter new name...",
    copyRunId: "Copy Run ID",
    runIdCopied: "Run ID copied",
    openCanvas: "Open Canvas",
    updatedLabel: "Updated",
    modelLabel: "Model",
    sessionIdLabel: "Session",
    dragReorderHint: "Drag to reorder or drop onto a group header",
    contextMenuHint: "Right-click for more actions",
    groupAssign: "Group",
    ungrouped: "Ungrouped",
    groupPlaceholder: "Group name (blank to ungroup)",
    justNow: "just now",
    minutesAgo: "{n}m ago",
    hoursAgo: "{n}h ago",
    daysAgo: "{n}d ago",
    switchModelTitle: "Switch Model & Runtime",
    switchModelTargetLabel: "Target Model / Runtime",
    switchModelRuntimeLabel: "Target Runtime",
    switchModelModelLabel: "Available Model",
    switchModelEffortLabel: "Reasoning Effort",
    switchModelEffortDefault: "Default (no effort suffix)",
    switchModelRefresh: "Refresh models",
    switchModelNoModels: "No models discovered for this runtime yet — refresh or use custom below.",
    switchModelUnavailable: "Unavailable",
    switchModelDefaultBadge: "Default external",
    switchModelDefaultRuntime: "Default External Runtime",
    switchModelCurrentPrefix: "Current",
    switchModelPreviewLabel: "Resolved target",
    switchModelRunningWarning: "This agent is currently running. Switching aborts the active turn, rolls back its uncommitted file edits, and restarts on the new model or runtime.",
    switchModelConfirm: "Switch & Restart",
    switchModelConfirmIdle: "Confirm Switch",
    saveTemplateTitle: "Save as Workflow Template",
    templateNameLabel: "Template Name",
    templateScopeProject: "Current Project (.plexus/workflows)",
    templateScopeGlobal: "Global Library",
    templateDescLabel: "Description (optional)",
    templateOverwriteLabel: "Overwrite if template exists",
    saveTemplateBtn: "Save Template",
    tabs: {
      workflow: "Workflows",
      inbox: "Needs you",
      kanban: "Kanban",
      groups: "Groups",
      teamwork: "Team",
      sessions: "Sessions",
      providers: "Models & Runtimes",
      settings: "Settings",
    },
  },
  workflow: {
    statusLabel: {
      pending: "Pending",
      running: "Running",
      waiting: "Waiting for review",
      completed: "Completed",
      errored: "Errored",
      stopped: "Paused",
    },
    defaultTitle: "Untitled Workflow",
    phasesUnit: "phases",
    holesUnit: "open",
    subagentsUnit: "agents",
    stepsUnit: "steps",
    moreActorsLabel: "+{count} more",
    configBtn: "Settings",
    pauseBtn: "Pause",
    confirmPauseBtn: "Confirm Pause",
    cancelPauseBtn: "Cancel Pause",
    pauseArmHint: "Click to confirm pause",
    resumeBtn: "Resume",
    pauseDisabledHint: "Cannot pause in current state",
    resumeDisabledHint: "Cannot resume in current state",
    resumeFromErrorHint: "Resume in-place (keeps original workflow and actor sessions)",
    amendBtn: "Amend",
    deleteBtn: "Delete",
    confirmDeleteBtn: "Confirm Delete",
    stopAndDeleteBtn: "Stop & Delete",
    cancelDeleteBtn: "Cancel",
    expandPaneBtn: "Details",
    tabProgress: "Progress",
    tabTranscript: "Script & Log",
    maxConcurrency: "Max Concurrency",
    adjustedFrom: "from run",
    subagentPrefix: "Agent",
    workingSubagents: "active",
    artifactsUnit: "artifacts",
    tasksUnit: "tasks",
    turnToolLabel: "turn {turn} · {tool}",
    turnToolsSummary: "turn {turn} · {tools} tool calls",
    turnOnlyLabel: "turn {turn}",
    truncatedGraphNotice: "Workflow exceeded static graph bounds; trailing phases are rendered live from runtime state.",
    sessionBtn: "Session",
    cachedBadge: "Cached",
    cachedSessionArchivedHint: "This node reused a cached predecessor result whose original session was already archived.",
    holeHoverPrefix: "Node",
    holeHoverSuffix: "· lead agent fills",
    waitingReviewTitle: "Awaiting Review",
    waitingAgentBriefBadge: "Preparing",
    briefReadyBadge: "Ready",
    waitingAgentBriefNotice: "Workflow paused while the lead agent prepares the summary and options.",
    briefReadyNotice: "Summary is ready. Open Needs You to review and choose the next step.",
    openNeedsYouBtn: "Open in Needs You",
    nudgeMainAgentBtn: "Nudge Lead Agent",
    holeNudgeSent: "Lead agent nudged. Updates will appear in Needs You.",
    developerOptionsToggle: "Developer Options",
    internalPromptLabel: "Internal node note (agent-only)",
    holeIdLabel: "Node ID",
    fillHoleBtn: "Submit",
    fillHolePlaceholder: 'const w = agent("worker"); return await w.ask("...");',
    holeDecisionLabel: "Decision for Main Session",
    holeDecisionPlaceholder: "Enter your decision to forward to the main session...",
    sendHoleDecisionBtn: "Send to Main Session",
    holeDecisionSent: "Sent to main session.",
    providerPausedTitle: "Workflow auto-paused (quota exhausted / network disconnect / upstream unavailable)",
    resumeRetryBtn: "Resume & Retry",
    sessionNotFoundPausedTitle: "Subagent native session missing — paused safely to protect settled history",
    sessionNotFoundPausedDesc:
      "The underlying native session no longer exists and cannot recover via normal retry. Reset the actor's native session to rebuild cleanly from settled checkpoint history and continue.",
    sessionNotFoundResetBtn: "Reset Native Session & Rebuild from Checkpoint",
    sessionNotFoundResettingBtn: "Rebuilding Checkpoint...",
    sessionNotFoundCheckpointReadyTitle: "Checkpoint ready — click Resume & Retry to continue",
    sessionNotFoundResetSuccessNotice: "Actor native session reset and rebuilt from checkpoint",
    escalationTitle: "Needs Input",
    escalationPlaceholder: "Type reply...",
    replyEscalationBtn: "Reply",
    dismissEscalationBtn: "Dismiss",
    amendSectionTitle: "Amend Script",
    launchAmendedBtn: "Run Amended",
    artifactsDockTitle: "Artifacts",
    emptyRunHint: "Select a template or write a script to start.",
    quickLauncherTitle: "New Workflow",
    quickLaunchBtn: "Run",
    quickScriptPlaceholder: 'phase("Draft");\nconst a = agent("writer");\nreturn await a.ask("Summarize workspace");',
    defaultModelOption: "Default",
    defaultConcurrencyLabel: "Default",
    configPopoverTitle: "Run Settings",
    subagentModelLabel: "Subagent Model",
    subagentModelScopeHint: "Applies to new actors without an explicit script model",
    concurrencyRangeHint: "Enter an integer between 1 and 1024",
    settingsReadonlyHint: "Completed or superseded runs are read-only",
    scriptSessionDefault: "Default",
    applyBtn: "Apply",
    decreaseLiveConcurrency: "Decrease Concurrency",
    increaseLiveConcurrency: "Increase Concurrency",
    confirmDialogTitle: "Start Workflow",
    stagesUnit: "stages",
    executionPlan: "Stages",
    actorsUnit: "agents",
    modelPolicyLabel: "Subagent Model",
    policyUnset: "Default",
    policyPreset: "Configured model",
    policyCustom: "Custom",
    customModelPlaceholder: "provider/model",
    defaultParallelHint: "Default 4",
    explicitBindings: "Explicit Bindings",
    authorizedCommands: "Workspace Commands",
    declaredArtifacts: "Artifacts",
    cancelBtn: "Cancel",
    approveAndRunBtn: "Start",
    decreaseConcurrency: "Decrease Initial Concurrency",
    increaseConcurrency: "Increase Initial Concurrency",
    completionTitle: "Result",
    metricSteps: "Steps",
    metricTokens: "Tokens",
    metricSubagents: "Agents",
    metricDuration: "Duration",
    reportsTitle: "Reports",
    artifactBadge: "artifact",
    hubTitle: "Templates",
    hubCountUnit: "item(s)",
    hubEmpty: "No .dwf.ts scripts found.",
    prepareLaunchBtn: "Launch",
    worldObsTitle: "Workspace Log",
    worldObsEmpty: "No records yet.",
    streamedReportsTitle: "Stage Reports",
    sourceScriptTitle: "Script Source",
    noReportContent: "No content.",
    kpiRuns: "Workflows",
    kpiRunning: "Running",
    kpiSubagents: "Agents",
    kpiTokens: "Tokens",
    tabWorkspace: "Script steps",
    readsUnit: "reads",
    script: {
      eyebrow: "WORKSPACE",
      notStartedTitle: "The script has not run anything yet",
      notStartedBody: "Workspace reads, searches, and commands invoked by the script appear here.",
      phasesCount: "{count} phases",
      phasesCountOne: "1 phase",
      stepsCount: "{count} steps",
      stepsCountOne: "1 step",
      verbRead: "Read",
      verbSearched: "Searched",
      verbRan: "Ran",
      verbRunning: "Running",
      verbStep: "Step",
      searchIn: "in",
      startedAgo: "started {ago} ago",
      now: "now",
      exitCodePrefix: "exit {code}",
      timedOut: "timed out",
      failedStatus: "failed",
      replayed: "replayed",
      replayedHint: "Replayed from prior run cache on resume",
      resultFiles: "{count} files",
      resultMatches: "{count} matches",
      resultLines: "{count} lines",
      resultEmpty: "Nothing matched.",
      resultLoading: "Loading…",
      resultLoadFailed: "Could not load the result: {error}",
      resultTruncated: "Showing first {shown} of {total}",
      resultMore: "… {count} more",
      resultNoOutput: "No output.",
      stderrLabel: "stderr",
      argsTruncated: "Arguments were shortened before journaling.",
      listTruncated: "Only the first {count} steps are shown.",
      unavailable: "Script steps are unavailable for this run.",
      loadFailed: "Could not load the script's steps: {error}",
      copyBtn: "Copy",
      copiedBtn: "Copied",
      openAtPhase: "Open the script's steps at {phase}",
    },
    subViewOverview: "Overview",
    subViewCanvas: "Canvas",
    subViewTemplates: "Templates",
    noRunCanvasTitle: "No workflow run selected",
    noRunCanvasHint: "Pick a run from Overview or launch one from Templates.",
    goOverviewBtn: "Go to Overview",
    goTemplatesBtn: "Browse Templates",
    saveAsTemplateBtn: "Save Template",
    switchActorModelBtn: "Switch Model",
    reportsFallbackCardTitle: "Stage Reports",
    emptyArtifactsAndReports: "No artifacts or reports yet.",
    artifactLoading: "Loading artifact details...",
    artifactLoadFailed: "Failed to load artifact: {error}",
    artifactEmpty: "No entries yet.",
    filterScopeAll: "All Sources",
    filterScopeProject: "Project",
    filterScopeGlobal: "Global",
    createTemplateBtn: "New Template",
    deleteTemplateBtn: "Delete",
    confirmDeleteTemplate: "Confirm",
    viewFullReportsBtn: "View all",
    expandItemBtn: "Expand",
    collapseItemBtn: "Collapse",
    templateRequiredError: "Template name and script text are required",
    ownerLeadLabel: "Lead",
    ownerUnboundLabel: "Unbound",
    ownerSwitchBtn: "Switch Lead",
    ownerModalTitle: "Rebind Workflow Lead Session",
    ownerModalSubtitle: "Reads online host bridges and local history read-only without launching agents or modifying source files.",
    ownerRefreshBtn: "Refresh",
    ownerSearchPlaceholder: "Search session title, project, model, or directory...",
    ownerScopeAllDirs: "All Directories",
    ownerScopeCurrentDir: "Current Directory",
    ownerExpandAllFolders: "Expand All",
    ownerCollapseAllFolders: "Collapse All",
    ownerDirectoryAllOption: "All Project Directories",
    ownerFilterAll: "All",
    ownerBridgeOnline: "online",
    ownerBridgeOffline: "offline",
    ownerBridgeInstancesSuffix: "{count} instances",
    ownerDiscoveredSessionsLabel: "Discovered Host Sessions",
    ownerLoadingSessions: "Loading host sessions...",
    ownerNoDiscoveredSessions: "No matching host sessions found. Broaden filters or specify a target manually.",
    ownerSameCwdBadge: "Same cwd",
    ownerEmptyDetailHint: "Select a session on the left to inspect its project, wakeup path, and on-demand preview.",
    ownerDetailProjectLabel: "Project",
    ownerDetailCwdLabel: "Directory",
    ownerDetailHostLabel: "Host Runtime",
    ownerDetailReachabilityLabel: "Wakeup Path",
    ownerDetailModelLabel: "Model & Turns",
    ownerDetailSessionIdLabel: "Session ID",
    ownerDetailSafetyLabel: "Safety",
    ownerDetailSafetyValue: "Read-only scan; source files untouched",
    ownerReachabilityConfirmed: "Online · Direct Wakeup",
    ownerReachabilityUnverified: "Discovered · Bridge Unverified",
    ownerReachabilityOffline: "Offline · Queued in Outbox",
    ownerPreviewFirstPrompt: "First Prompt",
    ownerPreviewLastReply: "Latest Reply",
    ownerPreviewOnDemandTag: "On-demand · Not persisted",
    ownerPreviewLoading: "Loading preview on demand...",
    ownerPreviewUnavailable: "No readable text preview is available for this session.",
    ownerPreviewError: "Preview failed: {error}",
    ownerHostReadErrorHint: "{host} read error: {error}",
    ownerCountUnit: "",
    ownerTurnsUnit: "{count} turns",
    ownerOtherDirectoryGroup: "Unspecified Directory",
    ownerSelectedHint: "Select a session on the left, then confirm to switch lead ownership",
    ownerManualSectionTitle: "Manual / Offline Target",
    ownerHostLabel: "Host Runtime",
    ownerSessionIdLabel: "Lead Session ID",
    ownerSessionIdPlaceholder: "Enter Kettu / Antigravity / Plexus session ID...",
    ownerLabelInput: "Display Label (optional)",
    ownerLabelPlaceholder: "e.g. Kettu main window",
    ownerOfflineQueueHint: "This host bridge is currently offline. Wakeups will remain durably queued in the Outbox and deliver automatically once it reconnects.",
    ownerReplayPendingLabel: "Replay open holes, escalations, and pending decisions to the new lead",
    ownerNotifyNewLabel: "Send a <workflow-owner-handoff> summary message to the new lead",
    ownerConfirmBtn: "Confirm Rebind",
    ownerSavingBtn: "Rebinding...",
    ownerSessionRequiredError: "Both host runtime and lead session ID are required.",
    ownerReboundNotice: "Workflow lead session updated",
    ownerWakeupDelivered: "Wakeup delivered",
    ownerWakeupRetrying: "Retrying wakeup",
    ownerWakeupPending: "Wakeup queued",
    ownerWakeupTargetMissing: "Lead session missing",
    ownerWakeupDeadLetter: "Wakeup failed",
    ownerWakeupUnresolved: "Lead unbound",
    ownerWakeupFailedHint: "The last wakeup could not reach the previous lead session. Rebind to an active session to resume notifications.",
    ownerTerminalReadonlyHint: "Completed or superseded runs cannot change lead ownership",
  },
  kanban: {
    title: "Kanban",
    noBoard: "No board",
    cardsUnit: "items",
    newCardPlaceholder: "Card title",
    scopePlaceholder: "Notes (optional)",
    modelPlaceholder: "Model (optional)",
    addCardBtn: "Add",
    newBoardPlaceholder: "New board name",
    createBoardBtn: "Create",
    workspacePrefix: "workspace: ",
    acPrefix: "AC: ",
    acSuffix: " item(s)",
    leasePrefix: "Lease: ",
    claimBtn: "Claim",
    sendToReviewBtn: "Submit",
    approveDoneBtn: "Complete",
    sessionBtn: "Session",
    dispatchToMemberLabel: "Dispatch to member",
    dispatchBtn: "Dispatch",
    renameBoardAction: "Rename",
    deleteBoardAction: "Delete Board",
    confirmDeleteBoardBtn: "Confirm Delete",
    copyBoardId: "Copy Board ID",
    copiedBoardId: "Board ID copied",
    boardRenamedNotice: "Board renamed",
    boardDeletedNotice: "Board deleted",
  },
  group: {
    title: "Groups",
    newGroupBtn: "New Group",
    emptyTitle: "No groups yet",
    emptyHint: "Bring existing native sessions from multiple Agent Harnesses into one room, collaborate via @member or @all, and share a Kanban board to dispatch subagents.",
    createModalTitle: "New Group (Select Native Sessions)",
    addMembersModalTitle: "Add Native Session Members",
    nativeOnlyBanner: "Native Agent Harness sessions only — 100% of each session's native permissions and tools remain unrestricted. Plexus-created sessions exist strictly as isolated subagents.",
    unrestrictedBadge: "Native · Unrestricted",
    groupNameLabel: "Group Name",
    groupNamePlaceholder: "e.g. Core Architecture Room",
    cwdLabel: "Workspace Directory",
    boardBindLabel: "Shared Kanban Board",
    boardAutoCreate: "Auto-create dedicated Kanban board (1:1)",
    discoverSearchPlaceholder: "Filter native sessions by title, path, model, or ID...",
    discoverRefreshBtn: "Rescan",
    discoverLoading: "Scanning local native sessions...",
    discoverEmpty: "No matching native sessions found. Open a session in your harness or clear the filter.",
    harnessFilterAll: "All",
    selectedCountLabel: "{count} native session(s) selected",
    aliasPlaceholder: "@alias",
    rolePlaceholder: "Role (optional)",
    alreadyJoinedBadge: "In group",
    createConfirmBtn: "Create Group",
    addConfirmBtn: "Add Members",
    membersUnit: "native member(s)",
    addMemberBtn: "Add Native Member",
    pauseBtn: "Pause Room",
    resumeBtn: "Resume Room",
    pausedBadge: "Paused",
    cooldownBadge: "Guard Cooldown",
    resetCooldownBtn: "Clear Cooldown",
    renameAction: "Rename",
    deleteAction: "Delete Group",
    confirmDeleteHint: "Dissolves the group only; native sessions remain untouched",
    channelsTitle: "Channels",
    addChannelBtn: "New Channel",
    channelNamePlaceholder: "channel name (e.g. review)",
    channelTopicPlaceholder: "Topic (optional)",
    archiveChannelBtn: "Archive",
    archivedBadge: "Archived",
    composerPlaceholder: "Message the group — type @ for members/@all/@#channel, / for skills, Ctrl+V to paste images",
    composerPausedHint: "Group is paused. Resume to wake members again.",
    sendBtn: "Send",
    mentionAllLabel: "@all",
    mentionAllDesc: "Wake every native session member in this group",
    mentionChannelDesc: "Wake members subscribed to this channel",
    emptyMessagesHint: "Mention @member or @all below to start collaborating, or dispatch a card from the shared Kanban dock.",
    streamingLabel: "Responding live",
    dockKanbanTab: "Shared Kanban",
    dockMembersTab: "Native Members",
    dockGuardTab: "Guard & Channels",
    toggleDockTooltip: "Toggle right coordination dock",
    openSessionBtn: "Inspect",
    renameMemberBtn: "Rename member",
    renameMemberPlaceholder: "New @alias",
    renameMemberRolePlaceholder: "Role (optional, blank to clear)",
    renameMemberSaveBtn: "Save",
    renameMemberCancelBtn: "Cancel",
    renameMemberInvalidError: "Alias cannot be empty or contain whitespace, '@', '#', or reserved names (all/everyone/system/user).",
    renameMemberDuplicateError: "Another member in this group already uses that alias.",
    removeMemberBtn: "Remove",
    removeMemberHint: "Does not modify or delete native session files",
    nativeSessionIdLabel: "Native Session ID",
    memberStates: {
      waiting: "Waiting",
      working: "Working",
      stopped: "Stopped",
      paused: "Paused",
      removed: "Removed",
    },
    loopGuardTitle: "Bot Loop Guard",
    loopGuardDesc: "Caps autonomous member-to-member @mentions within a sliding window. Posting any human message clears cooldown immediately.",
    loopGuardEnabled: "Enable loop guard",
    loopGuardMaxEvents: "Max autonomous wakeups per window",
    loopGuardWindowSec: "Window duration (seconds)",
    loopGuardCooldownSec: "Cooldown duration (seconds)",
    loopGuardSaveBtn: "Save Guard Settings",
    loopGuardSaved: "Guard settings saved",
    dispatchCardSuccess: "Dispatched card to @{alias}",
  },
  teamwork: {
    title: "Team",
    emptyHint: "No active team runs.",
    newTeamPlaceholder: "Team task title",
    startTeamBtn: "New",
    specBadges: {
      openspec: "OpenSpec",
      markdown: "Markdown",
      none: "Direct",
    },
    openspecChangePrefix: "OpenSpec Change: ",
    markdownDocPrefix: "Doc: ",
    advanceToPrefix: "Advance to ",
    loopBackPrefix: "Return to ",
    delegateWorkflowBtn: "Start Workflow",
    dispatchKanbanBtn: "Create Board",
    stagePipeline: "Stages",
    roleRoster: "Members",
    verificationGates: "Checks",
    passed: "passed",
    pending: "pending",
    verifierPrefix: "verifier: ",
    sessionBtn: "Session",
    renameTeamAction: "Rename",
    deleteTeamAction: "Delete Team Run",
    confirmDeleteTeamBtn: "Confirm Delete",
    copyTeamId: "Copy Team ID",
    copiedTeamId: "Team ID copied",
    teamRenamedNotice: "Team run renamed",
    teamDeletedNotice: "Team run deleted",
  },
  sessions: {
    title: "Sessions",
    subtitle: "",
    emptyHint: "No sessions.",
    openNativeBtn: "Open Native Window",
    cancelBtn: "Stop",
    liveOutput: "Output",
    awaitingStream: "Awaiting output...",
    peerMessages: "Messages",
    messagePlaceholder: "Send a prompt... Type / for skills, Ctrl+V to paste images",
    sendBtn: "Send",
    switchModelBtn: "Switch Model",
    thinkingTitle: "Thinking",
    toolsTitle: "Tool Call",
    argsLabel: "Arguments",
    outputLabel: "Output",
    errorLabel: "Error",
    usageInput: "Input",
    usageOutput: "Output",
    usageCached: "Cached",
    usageTotal: "Total",
    attachImageBtn: "Image",
    attachFileBtn: "File",
    skillsBtn: "Skill",
    skillsEmpty: "No skills found for this workspace",
    steerLabel: "Steer active turn",
    copyCodeBtn: "Copy",
    copiedCodeBtn: "Copied",
    composerHint: "Enter to send · Shift+Enter newline · / for skills · Ctrl+V paste image",
    roleLabel: "Role",
    runningStatus: "Running",
    idleStatus: "Idle",
    completedStatus: "Completed",
    failedStatus: "Failed",
    cancelledStatus: "Cancelled",
    waitingStatus: "Waiting",
    removeAttachment: "Remove attachment",
    expandPrompt: "Show full prompt",
    collapsePrompt: "Collapse",
    scrollToBottom: "Scroll to bottom",
    retryBadgePrefix: "Retry ×",
    searchPlaceholder: "Search sessions, model, or run...",
    filterAll: "All",
    openingNative: "Opening native window...",
    closeLightbox: "Close preview",
    usageSummaryTitle: "Session usage ({turns} turns)",
    usageThought: "Thought",
    reorderHint: "Drag to reorder · Alt+Up/Down for keyboard",
    openedNativeExact: "Opened native session: {target}",
    openedNativeCopiedHint: " (window focused; session ID copied: {sessionId})",
    openedNativeWindow: "{label}{hint}",
    deleteBtn: "Delete Session",
    confirmDeleteBtn: "Confirm Delete",
    stopAndDeleteBtn: "Stop & Delete",
    copySessionId: "Copy Session ID",
    copiedSessionId: "Copied session ID",
    deletedNotice: "Session deleted",
    newSessionBtn: "New Session",
    newSessionTitle: "New Session",
    sessionNameLabel: "Session Name (optional)",
    sessionNamePlaceholder: "e.g. Architecture Review",
    sessionCwdLabel: "Workspace Directory",
    sessionSystemPromptLabel: "Additional System Prompt (optional)",
    createSessionBtn: "Create Session",
    renameBtn: "Rename",
    branchBtn: "Branch",
    branchFromTurnBtn: "Branch from here",
    branchHereBtn: "Branch here",
    confirmBranchHereBtn: "Confirm",
    cancelBranchHereBtn: "Cancel",
    duplicateBtn: "Duplicate",
    createdNotice: "Session created",
    renamedNotice: "Session renamed",
    branchedNotice: "Branched session created",
    duplicatedNotice: "Session duplicated",
    runningCountLabel: "{count} running",
    workflowOwnedBadge: "Workflow-Managed Session",
    workflowOwnedHint: "This session is owned by a workflow run; direct messages here will not flow back into the workflow engine. Resume or switch models on the workflow, or duplicate into a standalone session.",
    workflowComposerLocked: "Managed by workflow — use Resume Workflow or Duplicate as Standalone above",
    openWorkflowBtn: "Open Workflow",
    resumeWorkflowBtn: "Resume Workflow",
    duplicateStandaloneBtn: "Duplicate as Standalone",
    groupManagedBadge: "Group Native Mirror",
    groupManagedHint: "Read-only mirror managed by its Group room. Rename, switch models, or remove members from the Group room.",
    bridgeSubagentBadge: "Subagent",
    subagentCountBadge: "{count} child",
    expandSubagents: "Expand child sessions",
    collapseSubagents: "Collapse child sessions",
  },
  providers: {
    title: "Models & Runtimes",
    kpiRuntimes: "Runtimes",
    kpiProviders: "Providers",
    kpiMcp: "Host MCP",
    runtimesTitle: "Agent Harnesses & Runtimes",
    adaptersTitle: "Runtimes",
    gatewayLabel: "Local Model Gateway",
    noAdapters: "No runtimes registered.",
    noHarnesses: "No agent harnesses configured.",
    addHarnessTitle: "Add Harness",
    editHarnessTitle: "Edit Harness",
    ready: "ready",
    standby: "standby",
    colHarness: "Runtime",
    colId: "ID",
    colTier: "Tier",
    colStatus: "Status",
    colTransport: "Transport",
    colCommand: "Command",
    colInjection: "Model Injection",
    colRuntimeType: "Mode",
    hostManagedBadge: "Host-Managed",
    defaultBadge: "External Default",
    enabledBadge: "Enabled",
    disabledBadge: "Disabled",
    transportAcp: "ACP (stdio JSON-RPC)",
    transportZcodeAppServer: "ZCode App Server (stdio)",
    transportClaudeStreamJson: "Claude Code (stream-json)",
    transportCodexAppServer: "Codex App Server (JSON-RPC)",
    transportHostPull: "Host MCP Pull Bridge",
    fieldTransport: "Transport",
    fieldCommand: "Command",
    fieldArgs: "Args (space-separated)",
    fieldModelInjection: "External Model Env Injection",
    injectionNone: "None (host config)",
    injectionOpenAi: "OpenAI-compatible env",
    injectionAnthropic: "Anthropic-compatible env",
    injectionGemini: "Gemini-compatible env",
    fieldBaseUrlEnv: "Base URL Env (optional)",
    fieldApiKeyEnv: "API Key Env (optional)",
    fieldModelEnv: "Model Env (optional)",
    fieldEnabled: "Enabled",
    fieldPermissionPolicy: "Permission Policy",
    policyAutoEdit: "Auto-approve workspace edits (Recommended)",
    policyAsk: "Always ask before approval",
    policyFullAuto: "Full auto-approve",
    policyReadOnly: "Read-only (no writes)",
    fieldAdvertiseFsWrite: "Advertise whole-file writeTextFile callback (leave off)",
    fieldInjectMcp: "Auto-inject Plexus collaboration MCP",
    fieldDefaultExternal: "Default backend for external models",
    probeBtn: "Probe",
    probingLabel: "Probing...",
    probeOk: "Handshake OK",
    probeFail: "Probe Failed",
    cancelBtn: "Cancel",
    mcpTitle: "Host MCP Servers (Read-Only)",
    mcpRescanBtn: "Rescan",
    mcpScanningLabel: "Scanning...",
    mcpEmpty: "No MCP servers found in local host configs.",
    mcpSourceCol: "Source Config",
    mcpCommandCol: "Command",
    mcpRedactedSuffix: "env key(s) redacted",
    providersTitle: "Providers",
    noProviders: "No providers configured.",
    deleteBtn: "Delete",
    editBtn: "Edit",
    cancelEditBtn: "Cancel",
    colName: "Name",
    colProtocol: "Protocol",
    colModel: "Default Model",
    colEndpoint: "Endpoint",
    colActions: "Actions",
    formTitle: "Add Provider",
    editFormTitle: "Edit Provider",
    keepApiKeyHint: "Leave empty to keep existing key",
    fieldId: "Provider ID",
    fieldName: "Display Name",
    fieldProtocol: "Protocol",
    fieldBaseUrl: "Base URL",
    fieldModel: "Default Model",
    fieldKeyEnv: "Key Env Var",
    fieldApiKey: "API Key",
    idPlaceholder: "ID",
    namePlaceholder: "Name (optional)",
    baseUrlPlaceholder: "https://api.example.com/v1",
    modelPlaceholder: "Default model",
    keyEnvPlaceholder: "Env var name (optional)",
    apiKeyPlaceholder: "Direct key (optional)",
    saveBtn: "Save",
    routingTitle: "Default Subagent Routing",
    routingModeLabel: "Routing Mode",
    routingModeNative: "Host Native",
    routingModeDefault: "Plexus Default",
    routingModeOnly: "Plexus Only",
    routingModeNativeDesc: "Keep every host's built-in subagent native with zero SessionStart injection and zero PreToolUse interception; explicit Plexus Bridge calls require an explicit harnessId or model (saved presets below remain preserved).",
    routingModeDefaultDesc: "Enforced via runtime hooks only (never touches AGENTS.md): route unspecified subagents to the configured default below; allow host-native subagents when explicitly naming a native model/runtime; keep exempt built-ins native.",
    routingModeOnlyDesc: "Enforced via runtime hooks only (never touches AGENTS.md): intercept and route all non-exempt subagents through Plexus Bridge.",
    routingTargetUnset: "Not configured",
    routingTierLabel: "Default Permission Tier",
    routingTierRead: "Read-only (read)",
    routingTierWork: "Workspace write (work)",
    routingTierFull: "Full access (full)",
    routingStrictLabel: "Intercept non-exempt host built-in subagent calls via PreToolUse hook when Plexus routing is active",
    routingExemptLabel: "Exempt host built-in subagents (comma-separated)",
    routingSaveBtn: "Save Subagent Routing",
    routingSavedNote: "Saved",
    routingInvalidError: "Select or enter a default runtime and model before enabling Plexus routing.",
    routingSyncTitle: "Cross-Harness Runtime Hooks Sync (No AGENTS.md Edits)",
    routingSyncBtn: "Sync Runtime Hooks",
    routingDisableBtn: "Remove Managed Hooks",
    routingSyncedBadge: "Synced",
    routingUnsyncedBadge: "Not synced",
    routingNotDetectedBadge: "Not detected",
    modelsSectionTitle: "Configured Models",
    addModelBtn: "Add Model",
    configureModelBtn: "Configure",
    configureDefaultModelBtn: "Configure Default Model",
    setDefaultModelBtn: "Set Default",
    defaultModelBadge: "Default",
    modelConfigEditTitle: "Edit Model Configuration",
    modelConfigAddTitle: "Add Model Configuration",
    modelEnabledLabel: "Enabled",
    modelSetDefaultLabel: "Set as provider default",
    modelIdLabel: "Model ID",
    modelIdPlaceholder: "e.g. model-pro",
    modelContextWindowLabel: "Context Window",
    modelContextWindowHint: "Maximum input context window in tokens; leave blank to inherit provider default or unset.",
    modelMaxOutputLabel: "Max Output Tokens",
    modelMaxOutputHint: "Maximum output tokens per completion; applied as default by ModelGateway when omitted.",
    modelAdvancedTitle: "Advanced Configuration",
    modelInputTypesLabel: "Input Modalities",
    modelInputTypesHint: "Supported input types for this model; enabling Image automatically syncs vision support.",
    modelInputText: "Text",
    modelInputImage: "Image",
    modelInputVideo: "Video",
    modelInputPdf: "PDF",
    modelCapabilitiesLabel: "Model Capabilities",
    modelCapabilitiesHint: "Optional protocol capabilities advertised to orchestration and gateway layers.",
    modelCapStructuredOutput: "Structured Output",
    modelCapNativeWebSearch: "Native Web Search",
    modelCapMidSystem: "Mid-Conversation System",
    modelReasoningLevelsLabel: "Reasoning Levels (Low to High)",
    modelReasoningLevelsHint: "Ordered list of supported reasoning levels; drag pills to reorder or add custom level names.",
    modelAddReasoningBtn: "Add reasoning level",
    modelReasoningPlaceholder: "Level name (Enter to add)",
    modelReasoningEmptyHint: "Click + to add reasoning levels",
    modelReasoningMappingLabel: "Reasoning Parameter Mapping",
    modelReasoningMappingHint: "Declarative JSON merged into upstream requests: use {{reasoningLevel}} template placeholders or per-level keys (e.g. {\"low\": {...}, \"max\": {...}}).",
    modelFormatJsonBtn: "Format JSON",
    modelInsertTemplateBtn: "Insert Protocol Template",
    modelResetFormBtn: "Reset Form",
    modelIdRequiredError: "Model ID is required.",
    modelIdDuplicateError: "A model with this ID already exists under this provider.",
    modelPositiveIntError: "Context window and max output tokens must be positive integers.",
    modelReasoningTokenError: "Reasoning levels may only contain letters, digits, and ._- characters.",
    modelMappingJsonError: "Reasoning parameter mapping must be a valid JSON object.",
    modelCtxShort: "Ctx",
    modelOutShort: "Out",
    modelReasoningCountSuffix: "reasoning",
  },
  settings: {
    title: "Settings",
    appearanceTitle: "Appearance",
    themeLabel: "Theme",
    themeSlate: "Slate",
    themeObsidian: "Obsidian",
    themeLight: "Light",
    motionLabel: "Motion",
    motionFull: "Full",
    motionFullDesc: "Spring entrance, hover lift, shimmer, and pulsing status dots.",
    motionSubtle: "Subtle",
    motionSubtleDesc: "Opacity and color fades only; disables lift, bounce, and loops.",
    motionReduced: "Reduced",
    motionReducedDesc: "Disables all transitions and animations.",
    densityLabel: "Density",
    densityComfortable: "Comfortable",
    densityCompact: "Compact",
    languageTitle: "Language",
    zhCN: "简体中文",
    enUS: "English",
    handoffTitle: "Context Handoff Budget",
    handoffModeLabel: "Budget Policy",
    handoffModeRatio: "Proportional to target context window",
    handoffModeFixed: "Fixed positive integer cap",
    handoffModeUnlimited: "Lossless unbounded transfer",
    handoffRatioLabel: "Target window ratio (1–80%)",
    handoffMaxTokensLabel: "Max handoff tokens",
    handoffSaveBtn: "Save Handoff Policy",
    handoffSavedNote: "Saved",
    handoffInvalidError: "Enter a finite positive value (ratio within 1–80%, fixed cap positive integer).",
    runtimeLimitsTitle: "Bridge Concurrency & Gateway Timeouts",
    bridgeMaxConcurrentLabel: "Bridge max queued + running per caller (0 = unlimited)",
    bridgeMaxActiveLabel: "Bridge max active slots per caller (0 = unlimited; excess queues FIFO)",
    bridgeDefaultTimeoutLabel: "Bridge per-turn wall-clock timeout (ms, 0 = unlimited)",
    gatewayFirstByteTimeoutLabel: "Streaming first-byte / deep reasoning timeout (ms, 0 = unlimited)",
    gatewayStreamIdleTimeoutLabel: "Mid-stream chunk idle timeout (ms, 0 = unlimited)",
    gatewayNonStreamTimeoutLabel: "Non-streaming response timeout (ms, 0 = unlimited)",
    runtimeUnlimitedHint: "Hot-reloads immediately without restarting the daemon. 0 means unlimited (projected to max safe timer ceiling for DSH).",
    runtimeSaveBtn: "Save Runtime Limits",
    runtimeSavedNote: "Applied",
    runtimeInvalidError: "Enter non-negative integers (concurrency caps <= 1,000,000).",
    layoutTitle: "Workspace Layout",
    resetLayoutDesc: "Restore default pane widths and reset all custom drag-and-drop list orders.",
    resetLayoutBtn: "Reset All Panel Widths & Toggles",
  },
  inbox: {
    title: "Needs you",
    queueLabel: "Pending queue",
    emptyHint: "No pending approvals or requests.",
    shortcutsHint: "Shortcuts: J/K navigate, 1-9 select option, Enter submit",
    shortcutNav: "nav",
    shortcutPick: "pick",
    shortcutSubmit: "submit",
    resolvedTitle: "Resolved",
    submitBtn: "Submit",
    cancelBtn: "Decline",
    reasonPlaceholder: "Provide a reason or note...",
    answerPlaceholder: "Type a reply for the worker...",
    requireReasonHint: "Please provide a reason for the selected option.",
    approvalShelveHint: "You can switch views freely; this approval stays queued in Needs you.",
    newApprovalNotice: "Workflow launch awaiting approval",
    goToInboxBtn: "Open Needs You",
    dismissNoticeBtn: "Dismiss",
    viewScriptToggle: "View Script Source",
    hideScriptToggle: "Hide Script Source",
    rejectReasonPlaceholder: "Rejection reason (optional)...",
    kindLabels: {
      workflow_approval: "Launch Approval",
      acp_permission: "Permission",
      user_input: "Question",
      workflow_ask: "Decision",
      workflow_hole: "Stage Decision",
      broker_escalation: "Escalation",
      teamwork_gate: "Stage Gate",
    },
    otherAnswerPlaceholder: "Type a custom answer (optional)...",
    secretAnswerPlaceholder: "Enter secret value (masked)...",
    multiSelectHint: "Multi-select",
    answerAllQuestionsHint: "Please answer at least one question before submitting.",
    awaitingAgentBriefBadge: "Preparing",
    agentHandlingBadge: "Agent handling",
    briefReadyBadge: "Ready for review",
    awaitingAgentBriefHint: "Waiting for the lead agent's summary. Wait a moment, nudge below, or send an instruction directly.",
    agentHandlingHint: "The lead agent is handling this request automatically. You can still intervene directly below if needed.",
    nudgeMainAgentBtn: "Nudge Lead Agent",
    nudgeSentHint: "Lead agent nudged.",
    technicalDetailsToggle: "Technical Details",
    sentAtLabel: "Sent",
    resolvedAtLabel: "Resolved",
    durationLabel: "Duration",
    sourceWorkflowLabel: "Workflow",
    sourceActorLabel: "Actor",
    responderLabel: "Handled by",
    responderYou: "You",
    responderAgent: "Lead Agent",
    responderSystem: "System",
    promptLabel: "Request",
    decisionLabel: "Resolution",
    openWorkflowBtn: "Open workflow",
    openSessionBtn: "Open session",
    justNow: "just now",
    minutesAgo: "{n}m ago",
    hoursAgo: "{n}h ago",
    daysAgo: "{n}d ago",
    statusLabels: {
      pending: "Pending",
      escalated: "Escalated",
      answered: "Answered",
      cancelled: "Declined",
      expired: "Expired",
    },
  },
};

export function getMessages(locale: Locale = "zh-CN"): PlexusMessages {
  return locale === "en" ? EN : ZH_CN;
}
