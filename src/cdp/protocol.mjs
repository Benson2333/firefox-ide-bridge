// Minimal CDP protocol descriptor served at /json/protocol.
// Clients such as chrome-remote-interface build their domain API from this list;
// only implemented commands/events are advertised.

const domain = (name, commands = [], events = [], dependencies = []) => ({
  domain: name,
  ...(dependencies.length ? { dependencies } : {}),
  commands: commands.map((command) => ({ name: command })),
  events: events.map((event) => ({ name: event })),
});

export const CDP_PROTOCOL = {
  version: { major: '1', minor: '3' },
  domains: [
    domain('Browser', [
      'getVersion',
      'getBrowserContexts',
      'createBrowserContext',
      'disposeBrowserContext',
      'setDownloadBehavior',
      'grantPermissions',
      'resetPermissions',
      'close',
    ]),
    domain(
      'Target',
      [
        'setDiscoverTargets',
        'getTargets',
        'getTargetInfo',
        'attachToTarget',
        'detachFromTarget',
        'createTarget',
        'closeTarget',
        'activateTarget',
        'setAutoAttach',
        'sendMessageToTarget',
        'setAttachToFrames',
        'exposeDevToolsProtocol',
      ],
      ['targetCreated', 'targetDestroyed', 'targetInfoChanged', 'attachedToTarget', 'detachedFromTarget', 'receivedMessageFromTarget']
    ),
    domain(
      'Page',
      [
        'enable',
        'disable',
        'navigate',
        'reload',
        'captureScreenshot',
        'getFrameTree',
        'createIsolatedWorld',
        'addScriptToEvaluateOnNewDocument',
        'removeScriptToEvaluateOnNewDocument',
        'bringToFront',
        'close',
        'handleJavaScriptDialog',
        'setLifecycleEventsEnabled',
        'setBypassCSP',
        'getNavigationHistory',
        'getResourceTree',
      ],
      [
        'frameNavigated',
        'frameStartedLoading',
        'frameStoppedLoading',
        'lifecycleEvent',
        'loadEventFired',
        'domContentEventFired',
        'javascriptDialogOpening',
      ],
      ['Runtime']
    ),
    domain(
      'Runtime',
      [
        'enable',
        'disable',
        'evaluate',
        'callFunctionOn',
        'getProperties',
        'releaseObject',
        'releaseObjectGroup',
        'runIfWaitingForDebugger',
        'compileScript',
      ],
      ['consoleAPICalled', 'exceptionThrown', 'executionContextCreated', 'executionContextDestroyed', 'executionContextsCleared']
    ),
    domain(
      'DOM',
      [
        'enable',
        'disable',
        'getDocument',
        'querySelector',
        'querySelectorAll',
        'describeNode',
        'getBoxModel',
        'getOuterHTML',
        'setAttributeValue',
        'removeAttribute',
        'getAttributes',
        'focus',
        'resolveNode',
        'setFileInputFiles',
      ],
      ['documentUpdated']
    ),
    domain('Input', ['dispatchMouseEvent', 'dispatchKeyEvent', 'insertText', 'dispatchTouchEvent']),
    domain(
      'Network',
      [
        'enable',
        'disable',
        'setCacheDisabled',
        'setExtraHTTPHeaders',
        'setBlockedURLs',
        'getResponseBody',
        'getRequestPostData',
        'emulateNetworkConditions',
      ],
      ['requestWillBeSent', 'responseReceived', 'loadingFinished', 'loadingFailed']
    ),
    domain(
      'Fetch',
      ['enable', 'disable', 'continueRequest', 'failRequest', 'fulfillRequest', 'getResponseBody', 'continueWithAuth'],
      ['requestPaused']
    ),
    domain('Log', ['enable', 'disable', 'clear', 'startViolationsReport'], ['entryAdded']),
    domain(
      'Debugger',
      ['enable', 'disable', 'setBreakpointByUrl', 'setBreakpoint', 'removeBreakpoint', 'setPauseOnExceptions', 'pause', 'resume', 'setSkipAllPauses'],
      ['paused', 'resumed', 'scriptParsed']
    ),
    domain('Emulation', [
      'setDeviceMetricsOverride',
      'clearDeviceMetricsOverride',
      'setUserAgentOverride',
      'setGeolocationOverride',
      'setTimezoneOverride',
    ]),
    domain('Storage', ['getCookies', 'setCookie', 'clearCookies']),
    domain('Inspector', ['enable', 'disable'], ['detached']),
    domain('Security', ['enable', 'disable']),
    domain('Performance', ['enable', 'disable', 'getMetrics']),
    domain('Profiler', ['enable', 'disable', 'start', 'stop']),
    domain('HeapProfiler', ['enable', 'disable']),
    domain('Schema', ['getDomains']),
  ],
};
