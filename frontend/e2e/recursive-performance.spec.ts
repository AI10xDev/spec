import "./retirement-guard"
import { escapePerformancePopup } from "./performance-popup-close"
import { test, expect, type Page, type Route } from "@playwright/test"
import { createServer, type ViteDevServer } from "vite"
import type { MaintenanceView } from "../src/performance-placeholder"
let server: ViteDevServer; let url: string
test.beforeAll(async () => { server = await createServer({server:{host:"127.0.0.1",port:0}}); await server.listen(); url=server.resolvedUrls!.local[0] })
test.afterAll(async () => { await server?.close() })
const controls = (page: Page) => page.getByRole("dialog", { name: "Recursive performance" })
const performance = (page: Page) => page.getByRole("button", { name: "Performance", exact: true })
async function openPopup(page: Page, keyboard = false) {
  const opened = page.waitForEvent("popup")
  if (keyboard) await performance(page).press("Enter")
  else await performance(page).click()
  const child = await opened
  await expect(child).toHaveTitle("Performance | Spec")
  return child
}

async function fixture(page: Page, holdDraft = false) {
  let view: MaintenanceView = {session:null,source:"fixture:/source",publication:"per_milestone_review",usage:null}
  let reads = 0
  const writes: { path: string; body: any }[] = []; const held: Route[] = []
  await page.context().route("**/api/**", route => {
    expect(route.request().frame().page()).toBe(page)
    const path = new URL(route.request().url()).pathname
    if (path === "/api/maintenance/sessions") { reads++; return route.fulfill({json:view}) }
    if (path.startsWith("/api/maintenance/recursive/")) {
      const body=route.request().postDataJSON(); writes.push({path,body})
      if (path.endsWith("/draft")) {
        if (holdDraft) { held.push(route); return }
        view.session={id:"session-fixture",version:1,name:body.name,revision:body.revision,bug_review:false,performance_review:false,interval_seconds:900,next_at:0,status:"draft",reason:"",cycle:null,last_run:null,report:null,
          batch:{id:body.id,status:"draft",head:"b".repeat(40),scope:body.scope,author_name:body.author_name,author_email:body.author_email,reserved:0,completed:0,deadline:0,clean_sweeps:0,ledger_revision:0,binding:{task:{base:"b".repeat(40)}},feedback:[],coverage:[],hypotheses:[]}}
      } else if (path.endsWith("/approve")) {
        view.session!.batch!.status="running"; view.session!.version++; view.session!.bug_review=true
      } else if (path.endsWith("/feedback")) {
        view.session!.batch!.feedback.push({id:body.message_id,text:body.text,consumed:false}); view.session!.version++
      } else if (path.endsWith("/cancel") && view.session) {
        view.session.batch!.status="cancelled"; view.session.bug_review=false; view.session.version++
      }
      return route.fulfill({json:view})
    }
    if (path === "/api/config") return route.fulfill({json:{execution:false,chat:false,completion:false}})
    if (path === "/api/files") return route.fulfill({json:["a.md","b.md"].map(name=>({name,bytes:5,modified:0}))})
    if (path === "/api/queued-builds") return route.fulfill({json:[]})
    if (path.endsWith("/run")) return route.fulfill({json:null})
    if (path.startsWith("/api/files/")) return route.fulfill({json:{name:decodeURIComponent(path.split("/").at(-1)!),revision:"a".repeat(64),content:"Saved spec\n"}})
    throw new Error(`Unexpected ${path}`)
  })
  await page.goto(`${url}#token=recursive-fixture`)
  await page.getByRole("tabpanel").getByRole("button",{name:/a.md/}).click()
  return {writes,held,reads:()=>reads,consumeFeedback:()=>{
    view.session!.batch!.feedback[0].consumed = true
    view.session!.batch!.hypotheses.push({id:"h1",severity:"moderate",claim:"Check the reported boundary",disposition:"open",evidence:["fixture observation"]})
    view.session!.version++
  }}
}
test("captures focus once, reviews exact batch, explicit approval and durable feedback are distinct",async({page})=>{
  const {writes,consumeFeedback}=await fixture(page)
  const popup=await openPopup(page,true); const dialog=controls(popup)
  await expect(popup.getByRole("button",{name:"Close Performance"})).toBeFocused()
  await expect(controls(page)).toHaveCount(0)
  expect(popup.url()).toBe("about:blank")
  await dialog.getByLabel("Batch target").selectOption("spec")
  await expect(dialog).toContainText("a.md"); expect(writes).toHaveLength(0)
  await page.getByRole("tabpanel").getByRole("button",{name:/b.md/}).click()
  await performance(page).click()
  expect(page.context().pages()).toEqual([page,popup])
  await expect(dialog).toContainText("a.md")
  await dialog.getByLabel("Commit author name",{exact:true}).fill("Fixture")
  await dialog.getByLabel("Commit author email",{exact:true}).fill("fixture@example.invalid")
  await dialog.getByRole("button",{name:"Review recursive batch"}).click()
  await expect(dialog.getByRole("button",{name:"Approve & run"})).toBeEnabled()
  expect(writes).toHaveLength(1); expect(writes[0].body.name).toBe("a.md")
  await dialog.getByRole("button",{name:"Approve & run"}).click()
  await expect(dialog).toContainText("Batch: running"); expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual({path:"/api/maintenance/recursive/approve",body:{id:writes[0].body.id,version:1}})
  await dialog.getByLabel("Recursive feedback",{exact:true}).fill("Verify boundary cases; no scope expansion.")
  await dialog.getByRole("button",{name:"Send feedback"}).click()
  await expect(dialog).toContainText("persisted; awaiting boundary")
  expect(writes).toHaveLength(3)
  expect(writes[2].body.id).toBe(writes[0].body.id)
  consumeFeedback()
  await expect(dialog).toContainText("included in cycle context",{timeout:10000})
  await dialog.getByText("Evidence ledger — unverified agent claims").click()
  await expect(dialog.getByText(/Check the reported boundary/)).toBeVisible()
  await dialog.getByRole("button",{name:"Cancel recursive batch"}).click()
  await expect(dialog).toContainText("Batch: cancelled")
  expect(writes).toHaveLength(4)
})
test("native close and reopen preserve a hung draft and one controller; late draft cannot undo cancellation",async({page})=>{
  await page.clock.install()
  await page.clock.pauseAt(new Date(Date.now()+2000))
  const {writes,held,reads}=await fixture(page,true)
  const popup=await openPopup(page); const dialog=controls(popup)
  await dialog.getByLabel("Batch target").selectOption("spec")
  await dialog.getByLabel("Commit author name",{exact:true}).fill("Fixture")
  await dialog.getByLabel("Commit author email",{exact:true}).fill("fixture@example.invalid")
  await dialog.getByRole("button",{name:"Review recursive batch"}).click()
  await expect.poll(()=>held.length).toBe(1)
  await expect(dialog.getByRole("button",{name:"Cancel recursive batch"})).toBeEnabled()
  await popup.close()
  await page.clock.runFor(300)
  await expect(controls(page).getByRole("button",{name:"Cancel recursive batch"})).toBeEnabled()
  await page.getByRole("tabpanel").getByRole("button",{name:/b.md/}).click()
  const reopened=await openPopup(page); const restored=controls(reopened)
  expect(writes).toHaveLength(1)
  expect(reads()).toBe(1)
  await expect(restored).toContainText("a.md")
  await expect(restored.getByLabel("Commit author name",{exact:true})).toHaveValue("Fixture")
  await restored.getByRole("button",{name:"Cancel recursive batch"}).click()
  await expect.poll(()=>writes.length).toBe(2)
  expect(writes[1].body.id).toBe(writes[0].body.id)
  expect(writes[1].path).toMatch(/cancel$/)
  await expect(restored.getByRole("button",{name:"Review recursive batch"})).toBeEnabled()
  const {id,name,revision,scope,author_name,author_email}=writes[0].body
  const late: MaintenanceView = {source:"STALE",publication:"none",usage:null,session:{id:"late",version:1,name,revision,bug_review:false,performance_review:false,interval_seconds:900,next_at:0,status:"draft",reason:"",cycle:null,last_run:null,report:null,batch:{id,status:"draft",head:"b",scope,author_name,author_email,reserved:0,completed:0,deadline:0,clean_sweeps:0,ledger_revision:0,binding:{task:{base:"b"}},feedback:[],coverage:[],hypotheses:[]}}}
  const finished=page.waitForEvent("requestfinished", request=>request === held[0].request())
  await held[0].fulfill({json:late})
  // Observe the late response reaching the app, not just that the UI rejected it
  // before the browser received it. A poll must not mask the outcome.
  await finished
  await expect(restored.getByRole("button",{name:"Approve & run"})).toHaveCount(0)
  await expect(restored).not.toContainText("STALE")
  expect(writes).toHaveLength(2)
})
test("dirty captured text blocks drafting and is never uploaded",async({page})=>{
  const {writes}=await fixture(page)
  const dialog=controls(await openPopup(page))
  await dialog.getByLabel("Batch target").selectOption("spec")
  await page.getByRole("textbox",{name:"Edit a.md",exact:true}).fill("Unsaved private draft")
  await dialog.getByLabel("Commit author name",{exact:true}).fill("Fixture")
  await dialog.getByLabel("Commit author email",{exact:true}).fill("fixture@example.invalid")
  await expect(dialog.getByRole("button",{name:"Review recursive batch"})).toBeDisabled()
  await expect(dialog).toContainText("Save the captured spec")
  expect(writes).toHaveLength(0)
})

for (const failure of ["blocked", "failed"] as const) {
  test(`${failure} popup falls back inline, then restores the same narrow controls on retry`,async({page})=>{
    await page.addInitScript(failure => {
      const open = window.open.bind(window)
      window.open = (url, target, features) => {
        window.open = open
        if (failure === "failed") throw new DOMException("Fixture popup setup failed")
        return null
      }
    }, failure)
    const {writes}=await fixture(page)
    await performance(page).click()
    await expect(page.getByRole("status").filter({hasText:"The controls are available here"})).toBeVisible()
    await controls(page).getByLabel("Commit author name",{exact:true}).fill("Preserved")
    const popup=await openPopup(page)
    await popup.setViewportSize({width:320,height:400})
    const close=popup.getByRole("button",{name:"Close Performance"})
    await expect(close).toBeFocused()
    await expect(controls(popup).getByLabel("Commit author name",{exact:true})).toHaveValue("Preserved")
    await expect(controls(popup).getByRole("button",{name:"Cancel recursive batch"})).toBeInViewport()
    expect(await popup.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await escapePerformancePopup(popup, page)
    await expect(performance(page)).toBeFocused()
    await expect(controls(page)).toHaveCount(0)
    expect(writes).toEqual([])
  })
}

test("workspace teardown closes Performance without a mutation",async({page})=>{
  const {writes}=await fixture(page)
  const popup=await openPopup(page)
  await expect(controls(popup)).toBeVisible()
  const closed=popup.waitForEvent("close")
  // A live parent remains after navigating, so the browser isn't closing the
  // popup just because the test context is shutting down.
  await page.goto("about:blank")
  await closed
  expect(writes).toEqual([])
})
