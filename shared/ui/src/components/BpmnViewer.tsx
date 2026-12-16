import { useEffect, useId, useRef, useState } from "react";
import { Alert, Button, Spinner } from "@patternfly/react-core";
import NavigatedViewer from "bpmn-js/lib/NavigatedViewer";
import { layoutProcess } from "bpmn-auto-layout";
import { mergeExpandedSubprocess } from "../utils/mergeExpandedSubprocess.js";
import { getViewerConfig } from "../viewerConfig";
import { retryDesSession, useDesSession } from "../desSession";

import "bpmn-js/dist/assets/diagram-js.css";
import "bpmn-js/dist/assets/bpmn-js.css";
import "bpmn-js/dist/assets/bpmn-font/css/bpmn.css";

const BPMNDI_NAMESPACE = "http://www.omg.org/spec/BPMN/20100524/DI";
const DI_NAMESPACE = "http://www.omg.org/spec/DD/20100524/DI";
const DC_NAMESPACE = "http://www.omg.org/spec/DD/20100524/DC";

interface Viewbox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BpmnViewerProps {
  xml: string;
  height?: number;
  title?: string;
}

function parseXml(xml: string): Document {
  const document = new DOMParser().parseFromString(xml, "application/xml");
  const parserError = document.querySelector("parsererror");
  if (parserError) {
    throw new Error(parserError.textContent || "BPMN XML is malformed");
  }
  return document;
}

function assertWellFormed(xml: string): void {
  parseXml(xml);
}

function hasDiagramInterchange(xml: string): boolean {
  const document = parseXml(xml);
  return document.getElementsByTagNameNS(BPMNDI_NAMESPACE, "BPMNDiagram").length > 0;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Return the XML unchanged if it has BPMN-DI, otherwise auto-layout it. */
async function withDiagramInterchange(xml: string): Promise<string> {
  if (hasDiagramInterchange(xml)) return xml;
  const { xml: laidOutXml, warnings: layoutWarnings } = await layoutProcess(xml);
  const merged = await mergeExpandedSubprocess(laidOutXml);
  if (layoutWarnings.length > 0 || merged.warnings.length > 0) {
    console.warn("BPMN layout warnings:", [...layoutWarnings, ...merged.warnings]);
  }
  return merged.xml;
}

function viewboxForDiagram(xml: string, viewportWidth: number, viewportHeight: number): Viewbox | null {
  if (!(viewportWidth > 0) || !(viewportHeight > 0)) return null;

  const document = new DOMParser().parseFromString(xml, "application/xml");
  const diagram = document.getElementsByTagNameNS(BPMNDI_NAMESPACE, "BPMNDiagram")[0];
  const plane = diagram?.getElementsByTagNameNS(BPMNDI_NAMESPACE, "BPMNPlane")[0];
  if (!plane) return null;

  const coordinates: Array<{ x: number; y: number }> = [];
  for (const bounds of Array.from(plane.getElementsByTagNameNS(DC_NAMESPACE, "Bounds"))) {
    if (["x", "y", "width", "height"].some((attribute) => bounds.getAttribute(attribute) === null)) {
      continue;
    }
    const x = Number(bounds.getAttribute("x"));
    const y = Number(bounds.getAttribute("y"));
    const width = Number(bounds.getAttribute("width"));
    const height = Number(bounds.getAttribute("height"));
    if ([x, y, width, height].every(Number.isFinite)) {
      coordinates.push({ x, y }, { x: x + width, y: y + height });
    }
  }
  for (const waypoint of Array.from(plane.getElementsByTagNameNS(DI_NAMESPACE, "waypoint"))) {
    if (["x", "y"].some((attribute) => waypoint.getAttribute(attribute) === null)) continue;
    const x = Number(waypoint.getAttribute("x"));
    const y = Number(waypoint.getAttribute("y"));
    if (Number.isFinite(x) && Number.isFinite(y)) coordinates.push({ x, y });
  }
  if (coordinates.length === 0) return null;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const point of coordinates) {
    minX = Math.min(minX, point.x);
    minY = Math.min(minY, point.y);
    maxX = Math.max(maxX, point.x);
    maxY = Math.max(maxY, point.y);
  }
  const padding = 40;
  let width = maxX - minX + padding * 2;
  let height = maxY - minY + padding * 2;
  if (!(width > 0) || !(height > 0)) return null;

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const aspectRatio = viewportWidth / viewportHeight;
  if (width / height < aspectRatio) {
    width = height * aspectRatio;
  } else {
    height = width / aspectRatio;
  }

  return {
    x: centerX - width / 2,
    y: centerY - height / 2,
    width,
    height,
  };
}

// PatternFly 6 collapses sections with `visibility: hidden` and `max-height: 0`
// rather than `display: none`, so a collapsed frame keeps its size.
function isRendered(element: HTMLElement): boolean {
  const check = (element as HTMLElement & {
    checkVisibility?: (options?: { visibilityProperty?: boolean }) => boolean;
  }).checkVisibility;
  if (typeof check === "function" && !check.call(element, { visibilityProperty: true })) {
    return false;
  }
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = window.getComputedStyle(parent);
    if (style.overflow !== "visible" && parent.getBoundingClientRect().height === 0) return false;
  }
  return true;
}

function waitForVisibleContainer(container: HTMLElement): {
  promise: Promise<boolean>;
  cancel: () => void;
} {
  if (typeof ResizeObserver === "undefined") {
    return { promise: Promise.resolve(true), cancel: () => undefined };
  }

  let observer: ResizeObserver | undefined;
  let interval: number | undefined;
  let finish: ((visible: boolean) => void) | undefined;
  const promise = new Promise<boolean>((resolve) => {
    finish = (visible) => {
      observer?.disconnect();
      if (interval !== undefined) window.clearInterval(interval);
      resolve(visible);
    };

    const check = () => {
      const { width, height } = container.getBoundingClientRect();
      if (width > 0 && height > 0 && isRendered(container)) finish?.(true);
    };

    observer = new ResizeObserver(check);
    observer.observe(container);
    interval = window.setInterval(check, 100);
    check();
  });

  return { promise, cancel: () => finish?.(false) };
}

function RenderErrorAlert({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <Alert
      variant="danger"
      title="BPMN diagram could not be rendered"
      isInline
      style={{ marginBottom: 8 }}
    >
      {message}
    </Alert>
  );
}

export function BpmnViewer({
  xml,
  height,
  title = "BPMN process diagram",
}: BpmnViewerProps) {
  const { trisotechUrl } = getViewerConfig();
  if (trisotechUrl) {
    // Taller default: DES's own toolbar, tabs and scrollbars take ~80px.
    return <TrisotechBpmnViewer xml={xml} height={height ?? 560} title={title} baseUrl={trisotechUrl} />;
  }
  return <BpmnJsViewer xml={xml} height={height ?? 320} title={title} />;
}

const frameBorderStyle = {
  border: "1px solid var(--pf-t--global--border--color--default, #c7c7c7)",
  borderRadius: "var(--pf-t--global--border--radius--small, 6px)",
} as const;

// Sign-in / waiting placeholder: a compact bordered box where the frame goes.
const placeholderStyle = {
  ...frameBorderStyle,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  flexWrap: "wrap",
  gap: 12,
  minHeight: 96,
  padding: 16,
  color: "var(--pf-t--global--text--color--subtle, #4d4d4d)",
} as const;

/**
 * Trisotech DES viewer: POSTs the XML unchanged (`model` field) into an
 * embedded frame; DES lays out models without BPMN-DI on import. The user's DES
 * session cookie authenticates the request, so DES must allow framing by this
 * origin and issue its session cookie with SameSite=None.
 */
function TrisotechBpmnViewer({
  xml,
  height,
  title,
  baseUrl,
}: Required<BpmnViewerProps> & { baseUrl: string }) {
  const formRef = useRef<HTMLFormElement>(null);
  const modelRef = useRef<HTMLInputElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const frameName = `trisotech-bpmn-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [renderError, setRenderError] = useState<string | null>(null);
  const session = useDesSession(baseUrl);
  // DES's sign-in redirect drops a POSTed model, so post only with a session.
  // If DES answers unexpectedly, post anyway.
  const canPost = session === "signed-in" || session === "unknown";

  useEffect(() => {
    const form = formRef.current;
    const model = modelRef.current;
    const frame = frameRef.current;
    if (!xml || !form || !model || !frame) return;
    try {
      assertWellFormed(xml);
    } catch (error) {
      setRenderError(errorMessage(error));
      return;
    }
    setRenderError(null);
    if (!canPost) return;

    // DES measures label text on load; a hidden frame (e.g. a collapsed
    // section) measures zero and renders the diagram without names.
    const visibilityWait = waitForVisibleContainer(frame);
    let cancelled = false;
    void visibilityWait.promise.then((visible) => {
      if (!visible || cancelled) return;
      model.value = xml;
      form.submit();
    });
    return () => {
      cancelled = true;
      visibilityWait.cancel();
    };
  }, [xml, baseUrl, canPost]);

  return (
    <div style={{ marginBlock: "var(--pf-t--global--spacer--md, 16px)" }}>
      <RenderErrorAlert message={renderError} />
      {session === "signed-out" && !renderError && (
        <div style={placeholderStyle}>
          <span>Sign in to Trisotech Digital Enterprise Server to view this diagram.</span>
          <Button
            variant="secondary"
            size="sm"
            component="a"
            href={`${baseUrl}/`}
            target="_blank"
            rel="noopener noreferrer"
          >
            Sign in
          </Button>
        </div>
      )}
      {session === "unreachable" && !renderError && (
        <div style={placeholderStyle}>
          <Spinner size="md" aria-hidden />
          <span>Waiting for Trisotech Digital Enterprise Server…</span>
        </div>
      )}
      {session === "unavailable" && !renderError && (
        <div style={placeholderStyle}>
          <span>Trisotech Digital Enterprise Server is not responding.</span>
          <Button variant="secondary" size="sm" onClick={() => void retryDesSession()}>
            Try again
          </Button>
        </div>
      )}
      <form
        ref={formRef}
        method="post"
        encType="multipart/form-data"
        action={`${baseUrl}/modeler/bpmnviewer/`}
        target={frameName}
        rel="noreferrer"
        hidden
      >
        <input ref={modelRef} type="hidden" name="model" />
      </form>
      <div
        hidden={session === "signed-out" || session === "unreachable" || session === "unavailable"}
        style={{ ...frameBorderStyle, height, minHeight: 200, resize: "vertical", overflow: "hidden" }}
      >
        <iframe
          ref={frameRef}
          name={frameName}
          title={title}
          referrerPolicy="no-referrer"
          style={{ display: "block", width: "100%", height: "100%", border: 0 }}
        />
      </div>
    </div>
  );
}

function BpmnJsViewer({ xml, height, title }: Required<BpmnViewerProps>) {
  const containerRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<NavigatedViewer | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  useEffect(() => {
    if (!containerRef.current) return;

    const viewer = new NavigatedViewer({ container: containerRef.current });
    viewerRef.current = viewer;

    return () => {
      viewer.destroy();
      viewerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !xml) return;

    let cancelled = false;
    let cancelVisibilityWait: (() => void) | undefined;
    setImportError(null);

    const renderDiagram = async () => {
      try {
        const xmlWithDiagram = await withDiagramInterchange(xml);
        if (cancelled) return;

        const { warnings } = await viewer.importXML(xmlWithDiagram);
        if (cancelled) return;

        const container = containerRef.current;
        if (!container) return;
        const bounds = container.getBoundingClientRect();
        if (bounds.width === 0 || bounds.height === 0) {
          const visibilityWait = waitForVisibleContainer(container);
          cancelVisibilityWait = visibilityWait.cancel;
          const becameVisible = await visibilityWait.promise;
          cancelVisibilityWait = undefined;
          if (!becameVisible || cancelled) return;
        }

        const canvas = viewer.get("canvas") as {
          zoom: (scale: string) => void;
          viewbox: (box: Viewbox) => void;
        };
        const viewport = container.getBoundingClientRect();
        const viewbox = viewboxForDiagram(xmlWithDiagram, viewport.width, viewport.height);
        if (viewbox) {
          canvas.viewbox(viewbox);
        } else {
          canvas.zoom("fit-viewport");
        }
        if (warnings.length > 0) {
          console.warn("BPMN import warnings:", warnings);
        }
      } catch (error) {
        if (!cancelled) setImportError(errorMessage(error));
      }
    };

    void renderDiagram();
    return () => {
      cancelled = true;
      cancelVisibilityWait?.();
    };
  }, [xml]);

  return (
    <>
      <RenderErrorAlert message={importError} />
      <div
        ref={containerRef}
        role="figure"
        aria-label={title}
        style={{ width: "100%", height, minHeight: 200, overflow: "hidden" }}
      />
    </>
  );
}
