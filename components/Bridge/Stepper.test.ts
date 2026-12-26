import { expect, it, jest } from "@jest/globals";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import BridgeStepper from "./Stepper";

const mockTransfer = { type: "", status: "" };
jest.mock("./context/TransferContext", () => ({ useTransfer: () => ({ transfer: mockTransfer }) }));
jest.mock("@mui/material", () => ({
  Stepper: ({ activeStep, children }: any) => createElement("div", { "data-index": activeStep }, children),
  Step: ({ children }: any) => children,
  StepLabel: ({ children }: any) => createElement("span", null, children),
}));

it.each([
  ["nevm-to-sys", "initialize", 0], ["nevm-to-sys", "confirm-freeze-burn-sys", 1],
  ["nevm-to-sys", "confirm-mint-sysx", 2], ["nevm-to-sys", "confirm-burn-sysx", 3],
  ["nevm-to-sys", "finalizing", 4], ["nevm-to-sys", "completed", 4],
  ["sys-to-nevm", "confirm-burn-sys", 1], ["sys-to-nevm", "confirm-burn-sysx", 2],
  ["sys-to-nevm", "generate-proofs", 3], ["sys-to-nevm", "finalizing", 4], ["sys-to-nevm", "completed", 4],
] satisfies [string, string, number][])("maps %s %s to step %i", (type, status, index) => {
  Object.assign(mockTransfer, { type, status });
  const html = renderToStaticMarkup(createElement(BridgeStepper));
  expect(html).toContain('data-index="' + index + '"');
  if (type === "nevm-to-sys" && index === 4) {
    expect(html).toContain(status === "finalizing" ? "Finalizing" : "Complete");
  }
});
