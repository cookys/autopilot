// mods/live/dock-twin.testkit.ts - 01MB34RQ: one surface for a test, whichever way the panel is drawn: the band box, or (>= 200
// columns, dock twins) the right-side Pane. In the dock the Pane is what the person reads and types in; the page digits and the
// fold toggle are still the band's own Buttons, so a press whose key the Pane does not draw goes to the band.
const walk = (n: any): any[] => (!n || typeof n !== 'object' ? [] : Array.isArray(n) ? n.flatMap(walk) : [n, ...walk(n.children)])

export async function mountSurface($: any, o: { dock: boolean; cols: number; maxRows: number; rows: number }) {
  const band = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'AbovePrompt', requestId: 'above-prompt', props: { bodyColumns: o.cols, maxRows: o.maxRows }, viewport: { columns: o.cols, rows: o.rows, isFullscreen: true } })
  await band.drawn()
  if (!(o.dock && o.cols >= 200)) return { drawn: () => band.drawn(), own: () => band.drawn(), press: (a: any) => band.press(a), input: (a: any) => band.input(a), unmount: () => band.unmount() }
  const pane = await $.ui.mount({ plugin: 'autopilot', surface: 'terminal', component: 'Pane', requestId: 'autopilot-live', props: { bodyColumns: 94, scroll: { bodyRows: 36, offset: 0 }, isFocused: true, placement: 'dock' }, viewport: { columns: o.cols, rows: o.rows, isFullscreen: true } })
  await pane.drawn()
  return {
    drawn: () => pane.drawn(),
    own: () => band.drawn(),
    press: async (a: any) => (walk(await pane.drawn()).some(n => n.props?.key === a.key) ? pane : band).press(a),
    input: (a: any) => pane.input(a),
    unmount: async () => { await pane.unmount(); await band.unmount() },
  }
}

// the Button with this hotkey: on the surface the person reads first, else the band's own
export const hotkeyOn = async (surface: { drawn: () => Promise<any>; own: () => Promise<any> }, letter: string): Promise<any> =>
  walk(await surface.drawn()).find(n => n.type === 'Button' && n.props?.hotkey === letter)
  ?? walk(await surface.own()).find(n => n.type === 'Button' && n.props?.hotkey === letter)

// where the cursor is, in one form for both surfaces: the box heads the card `卡 #03 / 3`; the Pane lists `共 3 張` and marks the cursor row `‣  3. `
export const cardPos = (shown: string): string => {
  const box = /卡 #\d+ \/ \d+/.exec(shown)
  if (box !== null) return box[0]
  const total = /共 (\d+) 張/.exec(shown), at = /‣\s*(\d+)\. /.exec(shown)
  return total !== null && at !== null ? '卡 #' + at[1].padStart(2, '0') + ' / ' + total[1] : '(no card position)'
}
