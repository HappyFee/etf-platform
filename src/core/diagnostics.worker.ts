import { buildRobustnessReport, buildValidationReport } from "./analysis";

self.onmessage = ({data}: MessageEvent<Parameters<typeof buildValidationReport>[0]>) => {
  self.postMessage({ robustness:buildRobustnessReport(data), validation:buildValidationReport(data) });
};
