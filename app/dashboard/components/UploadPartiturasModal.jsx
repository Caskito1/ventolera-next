"use client";

import { useEffect, useState } from "react";
import { auth } from "@/firebase";
import { MAX_PDF_BYTES } from "@/lib/storage";

const PDF_MIME = "application/pdf";

/** El navegador a veces no informa `application/pdf`; se acepta por extensión. */
function normalizePdfMime(file) {
  const type = String(file?.type ?? "").toLowerCase();
  if (type === PDF_MIME) return PDF_MIME;
  if (/\.pdf$/i.test(String(file?.name ?? ""))) return PDF_MIME;
  return null;
}

function apiErrorMessage(status, payload) {
  if (status === 401) return "Tu sesión venció. Volvé a iniciar sesión.";
  if (status === 403) return "No tenés permiso para cargar partituras.";
  if (status === 413) return payload?.error ?? "El archivo supera el máximo de 25 MB.";
  if (status === 404) return payload?.error ?? "No se encontró el archivo temporal.";
  return payload?.error ?? "No se pudo cargar la partitura.";
}

/** PUT directo al bucket con progreso (fetch no informa progreso de subida). */
function uploadToSignedUrl(uploadUrl, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", uploadUrl, true);
    xhr.setRequestHeader("Content-Type", PDF_MIME);

    xhr.upload.onprogress = (event) => {
      if (!event.lengthComputable) return;
      onProgress(Math.round((event.loaded / event.total) * 100));
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        resolve();
        return;
      }
      reject(new Error(`La subida devolvió HTTP ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("No se pudo conectar con el storage"));
    xhr.onabort = () => reject(new Error("La subida se canceló"));

    xhr.send(file);
  });
}

function truncateFileName(name, maxLength = 20) {
  if (!name) return "";
  return name.length > maxLength
    ? name.slice(0, maxLength) + "..."
    : name;
}

export default function UploadPartituraModal({
  onClose,
  instrumentos,
  onRefresh,
  onUploadSuccess,
}) {
  const [step, setStep] = useState(1);
  const [tema, setTema] = useState("");
  const [selectedInstruments, setSelectedInstruments] = useState([]);
  const [files, setFiles] = useState({});

  const [error, setError] = useState("");
  const [uploadStatus, setUploadStatus] = useState("idle"); // idle | uploading | success | partial
  const [progress, setProgress] = useState({});
  const [results, setResults] = useState({});

  const busy = uploadStatus === "uploading";

  /* ===============================
     🔒 Lock scroll + ESC
  ================================ */
  useEffect(() => {
    document.body.style.overflow = "hidden";

    const handleEsc = (e) => {
      if (e.key === "Escape" && !busy) {
        onClose();
      }
    };

    window.addEventListener("keydown", handleEsc);

    return () => {
      document.body.style.overflow = "auto";
      window.removeEventListener("keydown", handleEsc);
    };
  }, [onClose, busy]);

  /* ===============================
     🎼 Toggle instrumento
  ================================ */
  const toggleInstrument = (inst) => {
    setSelectedInstruments((prev) =>
      prev.includes(inst)
        ? prev.filter((i) => i !== inst)
        : [...prev, inst]
    );
  };

  /* ===============================
     📄 Manejo archivos
  ================================ */
  const handleFileChange = (inst, e) => {
    const selected = e.target.files[0];

    if (!selected) return;

    const mimeType = normalizePdfMime(selected);

    if (!mimeType) {
      setError("Solo se permiten archivos PDF.");
      e.target.value = "";
      return;
    }

    if (selected.size <= 0) {
      setError("El archivo está vacío.");
      e.target.value = "";
      return;
    }

    if (selected.size > MAX_PDF_BYTES) {
      setError("El archivo supera el máximo de 25 MB.");
      e.target.value = "";
      return;
    }

    setError("");
    setFiles((prev) => ({
      ...prev,
      [inst]: selected,
    }));
    setProgress((prev) => ({ ...prev, [inst]: 0 }));
    setResults((prev) => {
      const copy = { ...prev };
      delete copy[inst];
      return copy;
    });
    if (!busy) setUploadStatus("idle");
  };

  const removeFile = (inst) => {
    setFiles((prev) => {
      const copy = { ...prev };
      delete copy[inst];
      return copy;
    });
    setProgress((prev) => {
      const copy = { ...prev };
      delete copy[inst];
      return copy;
    });
    setResults((prev) => {
      const copy = { ...prev };
      delete copy[inst];
      return copy;
    });
    if (!busy) setUploadStatus("idle");
  };

  /* ===============================
     ➡️ Navegación pasos
  ================================ */
  const nextStep = () => {
    if (step === 1 && !tema.trim()) {
      setError("Ingresá el nombre del tema.");
      return;
    }

    if (step === 2 && selectedInstruments.length === 0) {
      setError("Seleccioná al menos un instrumento.");
      return;
    }

    setError("");
    setStep(step + 1);
  };

  const prevStep = () => {
    setError("");
    setStep(step - 1);
  };

  /* ===============================
     🚀 Subida firmada
  ================================ */
  const processInstruments = async (lista, token, baseResults = results) => {
    const outcomes = { ...baseResults };

    const mark = (inst, status, extra = {}) => {
      outcomes[inst] = { status, ...extra };
      setResults({ ...outcomes });
    };

    for (const inst of lista) {
      const file = files[inst];

      if (!file) {
        mark(inst, "error", { error: "Falta el archivo." });
        continue;
      }

      const mimeType = normalizePdfMime(file);

      if (!mimeType) {
        mark(inst, "error", { error: "Solo se permiten archivos PDF." });
        continue;
      }

      if (file.size <= 0 || file.size > MAX_PDF_BYTES) {
        mark(inst, "error", {
          error:
            file.size <= 0
              ? "El archivo está vacío."
              : "El archivo supera el máximo de 25 MB.",
        });
        continue;
      }

      mark(inst, "uploading");
      setProgress((prev) => ({ ...prev, [inst]: 0 }));

      try {
        const urlRes = await fetch("/api/partituras/upload-url", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            tema: tema.trim(),
            instrumento: inst,
            mimeType,
            sizeBytes: file.size,
          }),
        });

        const urlData = await urlRes.json().catch(() => null);

        if (!urlRes.ok || !urlData?.uploadUrl || !urlData?.tempPath) {
          mark(inst, "error", {
            error: apiErrorMessage(urlRes.status, urlData),
          });
          continue;
        }

        try {
          await uploadToSignedUrl(urlData.uploadUrl, file, (value) =>
            setProgress((prev) => ({ ...prev, [inst]: value }))
          );
        } catch (uploadError) {
          mark(inst, "error", {
            error: uploadError?.message ?? "No se pudo subir el archivo.",
          });
          continue;
        }

        let finalizeRes;

        try {
          finalizeRes = await fetch("/api/partituras/finalize", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              tema: tema.trim(),
              instrumento: inst,
              tempPath: urlData.tempPath,
              originalName: file.name,
            }),
          });
        } catch (networkError) {
          // La respuesta se pudo perder aunque el doc ya esté escrito:
          // refrescar antes de ofrecer el reintento.
          try {
            await onRefresh?.();
          } catch (refreshError) {
            console.error("Error refrescando el listado:", refreshError);
          }
          mark(inst, "error", {
            error:
              "Error de red al confirmar. Se refrescó el listado: revisá si la partitura ya aparece antes de reintentar.",
          });
          continue;
        }

        const finalizeData = await finalizeRes.json().catch(() => null);

        if (!finalizeRes.ok) {
          mark(inst, "error", {
            error: apiErrorMessage(finalizeRes.status, finalizeData),
          });
          continue;
        }

        setProgress((prev) => ({ ...prev, [inst]: 100 }));
        mark(inst, "success", { version: finalizeData?.version ?? null });
      } catch (uploadError) {
        mark(inst, "error", {
          error: uploadError?.message ?? "No se pudo cargar la partitura.",
        });
      }
    }

    try {
      await onRefresh?.();
    } catch (refreshError) {
      console.error("Error refrescando el listado:", refreshError);
    }

    const values = Object.values(outcomes);
    const ok = values.filter((item) => item.status === "success").length;
    setUploadStatus(
      ok === selectedInstruments.length ? "success" : "partial"
    );
  };

  const handleSubmit = async () => {
    if (busy) return;

    if (Object.keys(files).length !== selectedInstruments.length) {
      setError("Faltan archivos por cargar");
      return;
    }

    for (const inst of selectedInstruments) {
      const file = files[inst];
      if (!file || !normalizePdfMime(file)) {
        setError("Solo se permiten archivos PDF.");
        return;
      }
      if (file.size <= 0) {
        setError("El archivo está vacío.");
        return;
      }
      if (file.size > MAX_PDF_BYTES) {
        setError("El archivo supera el máximo de 25 MB.");
        return;
      }
    }

    setError("");
    setStep(4);
    setUploadStatus("uploading");

    const initial = {};
    for (const inst of selectedInstruments) {
      initial[inst] = { status: "pending" };
    }
    setResults(initial);
    setProgress(
      Object.fromEntries(selectedInstruments.map((inst) => [inst, 0]))
    );

    try {
      const token = await auth.currentUser?.getIdToken();

      if (!token) {
        const sessionError = {
          status: "error",
          error: "Tu sesión venció. Volvé a iniciar sesión.",
        };
        setResults(
          Object.fromEntries(
            selectedInstruments.map((inst) => [inst, sessionError])
          )
        );
        setUploadStatus("partial");
        return;
      }

      await processInstruments(selectedInstruments, token, initial);
    } catch (uploadError) {
      console.error("Error subiendo partituras:", uploadError);
      setUploadStatus("partial");
      setError(
        uploadError?.message ?? "No se pudieron cargar las partituras."
      );
    }
  };

  const handleRetry = async () => {
    if (busy) return;

    const failed = Object.entries(results)
      .filter(([, result]) => result.status === "error")
      .map(([inst]) => inst);

    if (failed.length === 0) return;

    setError("");
    setUploadStatus("uploading");

    // Antes de reintentar, refrescar: un finalize con error de red pudo
    // haber escrito el doc igualmente.
    try {
      await onRefresh?.();
    } catch (refreshError) {
      console.error("Error refrescando el listado:", refreshError);
    }

    try {
      const token = await auth.currentUser?.getIdToken();

      if (!token) {
        setUploadStatus("partial");
        setError("Tu sesión venció. Volvé a iniciar sesión.");
        return;
      }

      await processInstruments(failed, token, results);
    } catch (uploadError) {
      console.error("Error reintentando partituras:", uploadError);
      setUploadStatus("partial");
      setError(
        uploadError?.message ?? "No se pudieron reintentar las partituras."
      );
    }
  };

  const handleClose = async () => {
    if (busy) return;
    if (onUploadSuccess) {
      try {
        await onUploadSuccess();
      } catch (closeError) {
        console.error("Error cerrando el modal:", closeError);
        onClose();
      }
      return;
    }
    onClose();
  };

  const successCount = Object.values(results).filter(
    (result) => result.status === "success"
  ).length;
  const total = selectedInstruments.length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div
        className="absolute inset-0 bg-black/60 backdrop-blur-sm"
        onClick={busy ? undefined : onClose}
      />

      <div className="relative bg-white sm:w-full w-[90%] max-w-md rounded-xl shadow-xl p-6 z-10 min-h-[510px] max-h-[85vh] overflow-y-auto flex flex-col ">
        {/* Header */}
        {step !== 4 && (
          <div className="relative flex items-center justify-center mb-6">
            {step > 1 && (
              <button
                onClick={prevStep}
                className="absolute left-0 p-2 pl-0 rounded-full transition cursor-pointer"
              >
                <img
                  src="/media/icons/arrow-left-black.webp"
                  alt="back-icon"
                  width={32}
                />
              </button>
            )}

            <p className="text-sm font-medium text-gray-600">
              Paso {step}/3
            </p>

            <button
              onClick={onClose}
              className="absolute right-0 p-2 rounded-full transition cursor-pointer"
            >
              <img src="/media/icons/close.webp" alt="" width={16} />
            </button>
          </div>
        )}

        <div className="flex-1 flex flex-col justify-center">
          {/* STEP 1 */}
          {step === 1 && (
            <div className="space-y-4">
              <p className="text-center">Ingresá el nombre del tema</p>
              <input
                type="text"
                value={tema}
                onChange={(e) => setTema(e.target.value)}
                placeholder="Nombre del tema"
                className="w-full border rounded-lg p-2 text-center"
              />
            </div>
          )}

          {/* STEP 2 */}
          {step === 2 && (
            <div className="space-y-4">
              <div className="grid gap-2">
                {instrumentos.map((inst) => {
                  const selected = selectedInstruments.includes(inst);

                  return (
                    <div
                      key={inst}
                      onClick={() => toggleInstrument(inst)}
                      className={`
                        cursor-pointer p-2 rounded-lg border transition text-center
                        ${
                          selected
                            ? "bg-orange-500 text-white border-orange-500"
                            : "bg-white hover:bg-gray-50"
                        }
                      `}
                    >
                      {inst}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* STEP 3 */}
          {step === 3 && (
            <div className="space-y-4">
              {selectedInstruments.map((inst) => {
                const hasFile = !!files[inst];

                return (
                  <div
                    key={inst}
                    className="bg-gray-50 border rounded-lg pl-4 py-2 "
                  >
                    <div className="grid grid-cols-[1fr_50px] items-center gap-4">
                      <div className="flex flex-col">
                        <p className="font-medium uppercase">{inst}</p>

                        {hasFile ? (
                          <p className="text-sm text-gray-600 truncate">
                            {truncateFileName(files[inst].name)}
                          </p>
                        ) : (
                          <p className="text-sm text-gray-400">
                            No hay archivo seleccionado
                          </p>
                        )}
                      </div>

                      <div className="flex justify-center items-center h-full">
                        {hasFile ? (
                          <button
                            onClick={() => removeFile(inst)}
                            className="text-red-500 hover:scale-110 transition"
                          >
                            ✕
                          </button>
                        ) : (
                          <label
                            htmlFor={`file-${inst}`}
                            className="cursor-pointer hover:scale-105 transition"
                          >
                            <img
                              src="/media/icons/upload-orange.webp"
                              alt="upload"
                              width={24}
                            />
                          </label>
                        )}
                      </div>
                    </div>

                    <input
                      id={`file-${inst}`}
                      type="file"
                      accept="application/pdf"
                      onChange={(e) => handleFileChange(inst, e)}
                      className="hidden"
                    />
                  </div>
                );
              })}
            </div>
          )}

          {step !== 4 && error && (
            <p className="text-red-500 text-sm mt-4">{error}</p>
          )}

          {/* STEP 4 */}
          {step === 4 && (
            <div className="flex flex-col items-center justify-center py-4 w-full">
              {uploadStatus === "uploading" && (
                <>
                  <div className="w-10 h-10 border-4 border-gray-300 border-t-orange-500 rounded-full animate-spin" />
                  <p className="mt-4 text-sm text-gray-600 text-center">
                    Subiendo partituras… {successCount} de {total} cargadas
                  </p>
                </>
              )}

              {uploadStatus === "success" && (
                <>
                  <div className="text-4xl text-green-600">✔</div>
                  <p className="mt-3 font-medium text-green-600 text-center">
                    Se cargaron {successCount} de {total} partituras
                  </p>
                </>
              )}

              {uploadStatus === "partial" && (
                <>
                  <div className="text-4xl text-red-600">✖</div>
                  <p className="mt-3 font-medium text-red-600 text-center">
                    Se cargaron {successCount} de {total} partituras
                  </p>
                </>
              )}

              {uploadStatus !== "idle" && (
                <div className="mt-4 w-full space-y-2">
                  {selectedInstruments.map((inst) => {
                    const result = results[inst];
                    const value = progress[inst] ?? 0;

                    return (
                      <div
                        key={inst}
                        className="border rounded-lg px-3 py-2 text-sm"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium uppercase">{inst}</span>
                          <span className="text-xs text-gray-500">
                            {result?.status === "success"
                              ? "Cargada"
                              : result?.status === "uploading"
                                ? `${value}%`
                                : result?.status === "error"
                                  ? "Error"
                                  : "Pendiente"}
                          </span>
                        </div>

                        {result?.status === "uploading" && (
                          <div className="mt-2 h-1.5 w-full bg-gray-200 rounded overflow-hidden">
                            <div
                              className="h-full bg-orange-500 transition-all"
                              style={{ width: `${value}%` }}
                            />
                          </div>
                        )}

                        {result?.error && (
                          <p className="mt-1 text-xs text-red-500">
                            {result.error}
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {uploadStatus === "partial" && error && (
                <p className="text-red-500 text-sm mt-3 text-center">
                  {error}
                </p>
              )}

              {uploadStatus === "partial" && (
                <div className="mt-4 flex w-full gap-2">
                  <button
                    onClick={() => {
                      setStep(3);
                      setUploadStatus("idle");
                      setError("");
                    }}
                    className="flex-1 px-4 py-2 bg-gray-200 text-gray-700 rounded-lg"
                  >
                    Volver
                  </button>
                  <button
                    onClick={handleRetry}
                    className="flex-1 px-4 py-2 bg-orange-500 text-white rounded-lg"
                  >
                    Reintentar fallidos
                  </button>
                </div>
              )}

              {uploadStatus === "success" && (
                <button
                  onClick={handleClose}
                  className="mt-5 px-4 py-2 bg-green-600 text-white rounded-lg"
                >
                  Cerrar
                </button>
              )}

              {uploadStatus === "partial" && (
                <button
                  onClick={handleClose}
                  className="mt-2 px-4 py-2 text-gray-600 rounded-lg"
                >
                  Cerrar
                </button>
              )}
            </div>
          )}
        </div>

        {step !== 4 && (
          <div className="pt-4">
            {step < 3 && (
              <button
                onClick={nextStep}
                className="w-full bg-orange-500 text-white py-2 rounded-lg flex justify-center gap-2 cursor-pointer"
              >
                Siguiente{" "}
                <img
                  src="media/icons/arrow-right-white.webp"
                  alt="next-icon"
                  width={24}
                />
              </button>
            )}

            {step === 3 && (
              <button
                onClick={handleSubmit}
                disabled={busy}
                className="w-full bg-orange-500 text-white py-2 rounded-lg disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
              >
                {busy ? "Subiendo..." : "Subir Partituras"}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
