import fs from "node:fs";
import path from "node:path";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CollapsiblePanel,
  PLEXUS_LOGO_BLADE_PATH,
  PLEXUS_LOGO_GRADIENTS,
  PlexusLogo,
  ResizableSplitter,
} from "../src/index.js";

afterEach(() => {
  cleanup();
});

describe("@plexus/ui layout primitives", () => {
  it("toggles CollapsiblePanel open/closed on header click and updates aria-expanded", () => {
    render(
      <CollapsiblePanel title="工作区详情" badge={3}>
        <div>Panel inner content</div>
      </CollapsiblePanel>,
    );

    const toggle = screen.getByRole("button", { name: /工作区详情/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Panel inner content")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Panel inner content")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Panel inner content")).toBeInTheDocument();
  });

  it("resizes via ResizableSplitter keyboard arrows respecting direction/clamp and resets on double-click", () => {
    const onChangeLeft = vi.fn();
    const onReset = vi.fn();
    const { rerender } = render(
      <ResizableSplitter
        ariaLabel="切换侧栏"
        value={224}
        min={180}
        max={300}
        direction="left"
        onChange={onChangeLeft}
        onReset={onReset}
      />,
    );

    const leftSep = screen.getByRole("separator", { name: "切换侧栏" });
    fireEvent.keyDown(leftSep, { key: "ArrowRight" });
    expect(onChangeLeft).toHaveBeenCalledWith(240);

    fireEvent.keyDown(leftSep, { key: "Home" });
    expect(onChangeLeft).toHaveBeenCalledWith(180);

    fireEvent.keyDown(leftSep, { key: "End" });
    expect(onChangeLeft).toHaveBeenCalledWith(300);

    fireEvent.doubleClick(leftSep);
    expect(onReset).toHaveBeenCalledOnce();

    const onChangeRight = vi.fn();
    rerender(
      <ResizableSplitter
        ariaLabel="切换分栏"
        value={440}
        min={300}
        max={600}
        direction="right"
        onChange={onChangeRight}
      />,
    );
    const rightSep = screen.getByRole("separator", { name: "切换分栏" });
    fireEvent.keyDown(rightSep, { key: "ArrowLeft" });
    expect(onChangeRight).toHaveBeenCalledWith(456);
  });

  it("keeps PlexusLogo, docs SVG, and web favicon in single-source parity", () => {
    const { container } = render(<PlexusLogo size={32} />);
    const paths = container.querySelectorAll("path");
    expect(paths).toHaveLength(3);
    paths.forEach((p) => expect(p.getAttribute("d")).toBe(PLEXUS_LOGO_BLADE_PATH));
    expect(container.querySelectorAll("linearGradient")).toHaveLength(6);

    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const docsSvg = fs.readFileSync(path.join(repoRoot, "docs/assets/plexus-logo.svg"), "utf8");
    const faviconSvg = fs.readFileSync(path.join(repoRoot, "apps/web/public/favicon.svg"), "utf8");
    expect(faviconSvg).toBe(docsSvg);
    expect(docsSvg).toContain(PLEXUS_LOGO_BLADE_PATH);
    for (const stop of [
      ...PLEXUS_LOGO_GRADIENTS.bg,
      ...PLEXUS_LOGO_GRADIENTS.light,
      ...PLEXUS_LOGO_GRADIENTS.slate,
      ...PLEXUS_LOGO_GRADIENTS.amber,
    ]) {
      expect(docsSvg).toContain(stop);
    }
  });
});
