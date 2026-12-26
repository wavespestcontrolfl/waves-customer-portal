import useAnswer from "../../hooks/useAnswer";

export const LIBRARY_API = "/admin/protocols/programs?";

/** One answer of the SOP library. No `params`: nothing is asked. */
export default function useLibraryData(params) {
  return useAnswer(params && LIBRARY_API + params);
}
