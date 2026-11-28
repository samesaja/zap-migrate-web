(function (root) {
  // Piecewise monthly pricing benchmarks calibrated to public 2025/2026 Zapier & Make plans.
  const ZAPIER_TIERS = [
    [0, 0],
    [100, 0],
    [750, 29.99],
    [2000, 73.5],
    [5000, 133.5],
    [10000, 193.5],
    [20000, 283.5],
    [50000, 448.5],
    [100000, 733.5],
  ];

  const MAKE_TIERS = [
    [0, 0],
    [1000, 0],
    [10000, 16],
    [40000, 58],
    [150000, 190],
    [500000, 550],
    [1000000, 1050],
  ];

  const HOSTING_COST = {
    small_vps: 6,
    dedicated_ops: 15,
    n8n_cloud: 24,
  };

  function interpolateTierCost(units, tiers, overageRatePerUnit) {
    if (!Number.isFinite(units) || units <= 0) {
      return 0;
    }
    for (let i = 1; i < tiers.length; i += 1) {
      const [u0, c0] = tiers[i - 1];
      const [u1, c1] = tiers[i];
      if (units <= u1) {
        if (u1 === u0) return c1;
        const ratio = (units - u0) / (u1 - u0);
        return c0 + ratio * (c1 - c0);
      }
    }
    const [maxUnits, maxCost] = tiers[tiers.length - 1];
    return maxCost + (units - maxUnits) * overageRatePerUnit;
  }

  function sanitizeNonNegative(value, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) {
      return fallback;
    }
    return num;
  }

  function round2(value) {
    return Math.round(value * 100) / 100;
  }

  /**
   * Calculate monthly/annual savings and payback periods when migrating from Zapier or Make to n8n.
   * Pure function so both the browser UI and Node verification tests use identical math.
   */
  function calculateRoi(rawInputs) {
    const inputs = rawInputs || {};
    const platform = inputs.platform === "make" ? "make" : "zapier";
    const runsPerMonth = sanitizeNonNegative(inputs.runsPerMonth, 0);
    const stepsPerRun = sanitizeNonNegative(inputs.stepsPerRun, 1);
    const aiStepsPerRun = sanitizeNonNegative(inputs.aiStepsPerRun, 0);
    const aiMultiplier = Math.max(1, sanitizeNonNegative(inputs.aiMultiplier, 3));
    const actualMonthlyBill = sanitizeNonNegative(inputs.actualMonthlyBill, 0);
    const hostingProfile = HOSTING_COST[inputs.hostingProfile]
      ? inputs.hostingProfile
      : "small_vps";

    const starterFee = sanitizeNonNegative(inputs.starterFee, 290);
    const fullOpsFee = sanitizeNonNegative(inputs.fullOpsFee, 690);

    let monthlyUnits = 0;
    let estimatedPlatformCost = 0;

    if (platform === "zapier") {
      // Zapier counts action steps; AI steps consume multiplier tasks (1x/3x/5x).
      const billableStepsPerRun = stepsPerRun + aiStepsPerRun * aiMultiplier;
      monthlyUnits = Math.round(runsPerMonth * billableStepsPerRun);
      estimatedPlatformCost = interpolateTierCost(monthlyUnits, ZAPIER_TIERS, 0.0065);
    } else {
      // Make counts trigger + every module/action + AI modules per run.
      const billableModulesPerRun = runsPerMonth > 0 ? stepsPerRun + 1 + aiStepsPerRun : 0;
      monthlyUnits = Math.round(runsPerMonth * billableModulesPerRun);
      estimatedPlatformCost = interpolateTierCost(monthlyUnits, MAKE_TIERS, 0.001);
    }

    const currentMonthlyCost = round2(
      actualMonthlyBill > 0 ? actualMonthlyBill : estimatedPlatformCost
    );

    const baseHostingMonthly = HOSTING_COST[hostingProfile];
    // Include realistic direct LLM API pass-through (~$0.0008/call) when AI steps are present.
    const directAiApiCost = round2(runsPerMonth * aiStepsPerRun * 0.0008);
    const n8nMonthlyCost = round2(baseHostingMonthly + directAiApiCost);

    const monthlySavings = round2(currentMonthlyCost - n8nMonthlyCost);
    const annualSavings = round2(monthlySavings * 12);

    const savingsPct =
      currentMonthlyCost > 0
        ? round2((monthlySavings / currentMonthlyCost) * 100)
        : 0;

    const starterPaybackWeeks =
      monthlySavings > 0
        ? round2((starterFee / monthlySavings) * 4.33)
        : null;

    const fullOpsPaybackWeeks =
      monthlySavings > 0
        ? round2((fullOpsFee / monthlySavings) * 4.33)
        : null;

    return {
      platform,
      unitLabel: platform === "zapier" ? "tasks/mo" : "credits/mo",
      monthlyUnits,
      estimatedPlatformCost: round2(estimatedPlatformCost),
      currentMonthlyCost,
      baseHostingMonthly,
      directAiApiCost,
      n8nMonthlyCost,
      monthlySavings,
      annualSavings,
      savingsPct,
      starterPaybackWeeks,
      fullOpsPaybackWeeks,
      shouldStayOnCurrentPlan: monthlySavings <= 0,
    };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = { calculateRoi };
  }

  if (typeof document === "undefined") {
    return;
  }

  const config = root.SITE_CONFIG || {};

  function formatUsd(amount) {
    const abs = Math.abs(amount);
    const sign = amount < 0 ? "-" : "";
    return `${sign}$${abs.toLocaleString("en-US", {
      minimumFractionDigits: abs >= 100 ? 0 : 2,
      maximumFractionDigits: abs >= 100 ? 0 : 2,
    })}`;
  }

  function formatInt(n) {
    return Math.round(n).toLocaleString("en-US");
  }

  function formatPayback(weeks) {
    if (weeks === null || !Number.isFinite(weeks)) {
      return "N/A";
    }
    if (weeks < 1) {
      return "< 1 week";
    }
    return `${weeks.toFixed(1)} wks`;
  }

  function buildAuditBrief(state, result, formValues) {
    const platformName = state.platform === "zapier" ? "Zapier" : "Make.com";
    const hostingNames = {
      small_vps: "Client VPS ($6/mo)",
      dedicated_ops: "Dedicated Ops VPS + Backups ($15/mo)",
      n8n_cloud: "n8n Cloud Starter ($24/mo)",
    };
    const workflowsText = formValues && formValues.workflowsNotes ? formValues.workflowsNotes.trim() : "";
    const railText = formValues && formValues.paymentRail ? formValues.paymentRail : "Wise / Bitwage / PayPal / USDC";

    const lines = [
      "Subject: Free 5-Minute Automation Migration Audit",
      "",
      `Current Platform: ${platformName}`,
      `Estimated Runs / Month: ${formatInt(state.runsPerMonth)}`,
      `Action Steps / Run: ${state.stepsPerRun} (AI steps/run: ${state.aiStepsPerRun})`,
      `Estimated Usage: ${formatInt(result.monthlyUnits)} ${result.unitLabel}`,
      `Current Monthly Bill: ${formatUsd(result.currentMonthlyCost)}/mo`,
      `Target Setup: ${hostingNames[state.hostingProfile]} (estimated ${formatUsd(result.n8nMonthlyCost)}/mo total)`,
      `Projected Annual Savings: ${formatUsd(Math.max(0, result.annualSavings))}/yr`,
      "",
      "Top workflows I want reviewed:",
      workflowsText || "1. [Describe workflow 1, e.g. Typeform -> HubSpot -> Slack]\n2. [Describe workflow 2]",
      "",
      `Preferred payment rail if we proceed: ${railText}`,
    ];

    return lines.join("\n");
  }

  document.addEventListener("DOMContentLoaded", function () {
    const state = {
      platform: "zapier",
      runsPerMonth: 10000,
      stepsPerRun: 5,
      aiStepsPerRun: 1,
      aiMultiplier: 3,
      hostingProfile: "small_vps",
      actualMonthlyBill: 0,
    };

    const els = {
      brandText: document.getElementById("brandText"),
      emailLinks: document.querySelectorAll("[data-config-email]"),
      bookingLinks: document.querySelectorAll("[data-config-booking]"),
      githubLink: document.getElementById("githubLink"),
      foundingBanner: document.getElementById("foundingBanner"),
      railsList: document.getElementById("railsList"),
      tabZapier: document.getElementById("tabZapier"),
      tabMake: document.getElementById("tabMake"),
      runsRange: document.getElementById("runsRange"),
      runsNumber: document.getElementById("runsNumber"),
      stepsRange: document.getElementById("stepsRange"),
      stepsNumber: document.getElementById("stepsNumber"),
      aiStepsNumber: document.getElementById("aiStepsNumber"),
      aiMultiplierSelect: document.getElementById("aiMultiplierSelect"),
      aiMultiplierGroup: document.getElementById("aiMultiplierGroup"),
      hostingSelect: document.getElementById("hostingSelect"),
      actualBillInput: document.getElementById("actualBillInput"),
      kpiMonthlySavings: document.getElementById("kpiMonthlySavings"),
      kpiMonthlySavingsSub: document.getElementById("kpiMonthlySavingsSub"),
      kpiMonthlySavingsCard: document.getElementById("kpiMonthlySavingsCard"),
      kpiAnnualSavings: document.getElementById("kpiAnnualSavings"),
      kpiAnnualSavingsSub: document.getElementById("kpiAnnualSavingsSub"),
      kpiPayback: document.getElementById("kpiPayback"),
      kpiPaybackSub: document.getElementById("kpiPaybackSub"),
      barCurrentLabel: document.getElementById("barCurrentLabel"),
      barCurrentCost: document.getElementById("barCurrentCost"),
      barCurrentFill: document.getElementById("barCurrentFill"),
      barN8nCost: document.getElementById("barN8nCost"),
      barN8nFill: document.getElementById("barN8nFill"),
      ledgerUnitsLabel: document.getElementById("ledgerUnitsLabel"),
      ledgerUnitsVal: document.getElementById("ledgerUnitsVal"),
      ledgerCurrentMo: document.getElementById("ledgerCurrentMo"),
      ledgerCurrentYr: document.getElementById("ledgerCurrentYr"),
      ledgerN8nHosting: document.getElementById("ledgerN8nHosting"),
      ledgerAiApi: document.getElementById("ledgerAiApi"),
      ledgerN8nMo: document.getElementById("ledgerN8nMo"),
      ledgerN8nYr: document.getElementById("ledgerN8nYr"),
      ledgerStarterPayback: document.getElementById("ledgerStarterPayback"),
      ledgerFullPayback: document.getElementById("ledgerFullPayback"),
      lowUsageBanner: document.getElementById("lowUsageBanner"),
      auditBriefText: document.getElementById("auditBriefText"),
      copyAuditBtn: document.getElementById("copyAuditBtn"),
      copyFeedback: document.getElementById("copyFeedback"),
      emailAuditBtn: document.getElementById("emailAuditBtn"),
      auditForm: document.getElementById("auditForm"),
      auditName: document.getElementById("auditName"),
      auditEmail: document.getElementById("auditEmail"),
      auditCompany: document.getElementById("auditCompany"),
      auditRail: document.getElementById("auditRail"),
      auditWorkflows: document.getElementById("auditWorkflows"),
      auditWebsiteFax: document.getElementById("auditWebsiteFax"),
      submitAuditBtn: document.getElementById("submitAuditBtn"),
      auditSubmitStatus: document.getElementById("auditSubmitStatus"),
    };

    function hydrateConfig() {
      if (els.brandText && config.brandLine) {
        els.brandText.textContent = config.brandLine;
      }
      if (els.githubLink && config.githubUrl) {
        els.githubLink.href = config.githubUrl;
      }
      if (config.email) {
        els.emailLinks.forEach((link) => {
          link.href = `mailto:${config.email}`;
          if (link.dataset.showEmail === "true") {
            link.textContent = config.email;
          }
        });
      }
      const trimmedBookingUrl = typeof config.bookingUrl === "string" ? config.bookingUrl.trim() : "";
      els.bookingLinks.forEach((link) => {
        if (trimmedBookingUrl) {
          link.href = trimmedBookingUrl;
          link.style.display = "";
        } else {
          link.style.display = "none";
        }
      });
      if (els.foundingBanner && config.foundingClientSlotsOpen > 0) {
        const starterF = config.pricing?.starter?.foundingUsd ?? 175;
        const fullF = config.pricing?.fullOps?.foundingUsd ?? 420;
        els.foundingBanner.textContent = `Founding Client Offer: ${config.foundingClientSlotsOpen} discounted slots open (${formatUsd(starterF)} Starter / ${formatUsd(fullF)} Full Ops) in exchange for an anonymized before-and-after savings case study.`;
      }
      if (els.railsList && Array.isArray(config.paymentRails)) {
        els.railsList.innerHTML = "";
        config.paymentRails.forEach((rail) => {
          const span = document.createElement("span");
          span.className = "rail-pill";
          span.textContent = rail;
          els.railsList.appendChild(span);
        });
      }
    }

    function render() {
      const starterFee = config.pricing?.starter?.regularUsd ?? 290;
      const fullOpsFee = config.pricing?.fullOps?.regularUsd ?? 690;

      const result = calculateRoi({
        ...state,
        starterFee,
        fullOpsFee,
      });

      const isZapier = state.platform === "zapier";
      els.tabZapier.classList.toggle("is-active", isZapier);
      els.tabMake.classList.toggle("is-active", !isZapier);
      els.aiMultiplierGroup.style.display = isZapier ? "block" : "none";

      // KPI cards
      if (result.shouldStayOnCurrentPlan) {
        els.kpiMonthlySavingsCard.classList.remove("is-positive");
        els.kpiMonthlySavingsCard.classList.add("is-warn");
        els.kpiMonthlySavings.textContent = "$0/mo";
        els.kpiMonthlySavingsSub.textContent = "Stay on current plan";
        els.kpiAnnualSavings.textContent = "$0/yr";
        els.kpiAnnualSavingsSub.textContent = "Usage too low for migration ROI";
        els.kpiPayback.textContent = "N/A";
        els.kpiPaybackSub.textContent = "No savings yet at this volume";
        els.lowUsageBanner.classList.add("is-visible");
      } else {
        els.kpiMonthlySavingsCard.classList.remove("is-warn");
        els.kpiMonthlySavingsCard.classList.add("is-positive");
        els.kpiMonthlySavings.textContent = `${formatUsd(result.monthlySavings)}/mo`;
        els.kpiMonthlySavingsSub.textContent = `${result.savingsPct.toFixed(0)}% lower monthly spend`;
        els.kpiAnnualSavings.textContent = `${formatUsd(result.annualSavings)}/yr`;
        els.kpiAnnualSavingsSub.textContent = "Recurring operational savings";
        els.kpiPayback.textContent = formatPayback(result.starterPaybackWeeks);
        els.kpiPaybackSub.textContent = `Starter ($${starterFee}) break-even`;
        els.lowUsageBanner.classList.remove("is-visible");
      }

      // Comparison bars
      const maxCost = Math.max(result.currentMonthlyCost, result.n8nMonthlyCost, 1);
      els.barCurrentLabel.textContent = isZapier ? "Zapier estimated spend" : "Make.com estimated spend";
      els.barCurrentCost.textContent = `${formatUsd(result.currentMonthlyCost)}/mo`;
      els.barCurrentFill.style.width = `${Math.min(100, (result.currentMonthlyCost / maxCost) * 100)}%`;

      els.barN8nCost.textContent = `${formatUsd(result.n8nMonthlyCost)}/mo`;
      els.barN8nFill.style.width = `${Math.min(100, (result.n8nMonthlyCost / maxCost) * 100)}%`;

      // Ledger table
      els.ledgerUnitsLabel.textContent = isZapier
        ? "Estimated monthly Zapier tasks"
        : "Estimated monthly Make credits";
      els.ledgerUnitsVal.textContent = `${formatInt(result.monthlyUnits)} ${result.unitLabel}`;
      els.ledgerCurrentMo.textContent = `${formatUsd(result.currentMonthlyCost)}/mo`;
      els.ledgerCurrentYr.textContent = `${formatUsd(result.currentMonthlyCost * 12)}/yr`;
      els.ledgerN8nHosting.textContent = `${formatUsd(result.baseHostingMonthly)}/mo`;
      els.ledgerAiApi.textContent = `${formatUsd(result.directAiApiCost)}/mo`;
      els.ledgerN8nMo.textContent = `${formatUsd(result.n8nMonthlyCost)}/mo`;
      els.ledgerN8nYr.textContent = `${formatUsd(result.n8nMonthlyCost * 12)}/yr`;
      els.ledgerStarterPayback.textContent = formatPayback(result.starterPaybackWeeks);
      els.ledgerFullPayback.textContent = formatPayback(result.fullOpsPaybackWeeks);

      // Audit Brief
      const formValues = {
        workflowsNotes: els.auditWorkflows ? els.auditWorkflows.value : "",
        paymentRail: els.auditRail ? els.auditRail.value : "",
      };
      const brief = buildAuditBrief(state, result, formValues);
      els.auditBriefText.value = brief;
      if (config.email && els.emailAuditBtn) {
        const subject = encodeURIComponent("Free 5-Minute Automation Migration Audit");
        const body = encodeURIComponent(brief);
        els.emailAuditBtn.href = `mailto:${config.email}?subject=${subject}&body=${body}`;
      }
    }

    function bindSyncRangeAndNumber(rangeEl, numEl, key, min, max) {
      rangeEl.addEventListener("input", function () {
        const v = Math.min(max, Math.max(min, Number(rangeEl.value) || min));
        state[key] = v;
        numEl.value = String(v);
        render();
      });
      numEl.addEventListener("input", function () {
        const v = Math.max(min, Number(numEl.value) || 0);
        state[key] = v;
        rangeEl.value = String(Math.min(max, v));
        render();
      });
    }

    els.tabZapier.addEventListener("click", function () {
      state.platform = "zapier";
      render();
    });
    els.tabMake.addEventListener("click", function () {
      state.platform = "make";
      render();
    });

    bindSyncRangeAndNumber(els.runsRange, els.runsNumber, "runsPerMonth", 0, 50000);
    bindSyncRangeAndNumber(els.stepsRange, els.stepsNumber, "stepsPerRun", 1, 20);

    els.aiStepsNumber.addEventListener("input", function () {
      state.aiStepsPerRun = Math.max(0, Number(els.aiStepsNumber.value) || 0);
      render();
    });
    els.aiMultiplierSelect.addEventListener("change", function () {
      state.aiMultiplier = Number(els.aiMultiplierSelect.value) || 3;
      render();
    });
    els.hostingSelect.addEventListener("change", function () {
      state.hostingProfile = els.hostingSelect.value;
      render();
    });
    els.actualBillInput.addEventListener("input", function () {
      state.actualMonthlyBill = Math.max(0, Number(els.actualBillInput.value) || 0);
      render();
    });

    els.copyAuditBtn.addEventListener("click", async function () {
      try {
        await navigator.clipboard.writeText(els.auditBriefText.value);
        els.copyFeedback.textContent = "Audit brief copied to clipboard.";
      } catch (_err) {
        els.auditBriefText.select();
        document.execCommand("copy");
        els.copyFeedback.textContent = "Audit brief selected and copied.";
      }
      setTimeout(function () {
        els.copyFeedback.textContent = "";
      }, 3000);
    });

    function showFormStatus(kind, message) {
      if (!els.auditSubmitStatus) return;
      els.auditSubmitStatus.className = `submit-status is-visible ${kind === "success" ? "is-success" : "is-error"}`;
      els.auditSubmitStatus.textContent = message;
    }

    if (els.auditWorkflows) {
      els.auditWorkflows.addEventListener("input", render);
    }
    if (els.auditRail) {
      els.auditRail.addEventListener("change", render);
    }

    if (els.auditForm) {
      els.auditForm.addEventListener("submit", async function (event) {
        event.preventDefault();
        const email = els.auditEmail ? els.auditEmail.value.trim() : "";
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
          showFormStatus("error", "Please enter a valid work email address.");
          if (els.auditEmail) els.auditEmail.focus();
          return;
        }

        const starterFee = config.pricing?.starter?.regularUsd ?? 290;
        const fullOpsFee = config.pricing?.fullOps?.regularUsd ?? 690;
        const roi = calculateRoi({ ...state, starterFee, fullOpsFee });
        const endpoint = config.apiAuditEndpoint || "/api/audit";

        if (els.submitAuditBtn) {
          els.submitAuditBtn.disabled = true;
          els.submitAuditBtn.textContent = "Sending...";
        }

        try {
          const response = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              name: els.auditName ? els.auditName.value.trim() : "",
              email,
              company: els.auditCompany ? els.auditCompany.value.trim() : "",
              paymentRail: els.auditRail ? els.auditRail.value : "Decide later",
              workflowsNotes: els.auditWorkflows ? els.auditWorkflows.value.trim() : "",
              companyFax: els.auditWebsiteFax ? els.auditWebsiteFax.value : "",
              platform: state.platform,
              runsPerMonth: state.runsPerMonth,
              stepsPerRun: state.stepsPerRun,
              aiStepsPerRun: state.aiStepsPerRun,
              aiMultiplier: state.aiMultiplier,
              hostingProfile: state.hostingProfile,
              actualMonthlyBill: state.actualMonthlyBill,
              monthlyUnits: roi.monthlyUnits,
              currentMonthlyCost: roi.currentMonthlyCost,
              n8nMonthlyCost: roi.n8nMonthlyCost,
              annualSavings: roi.annualSavings,
            }),
          });

          const data = await response.json().catch(() => ({}));
          if (!response.ok || !data.ok) {
            throw new Error(data.error || "Unable to submit audit request right now.");
          }

          const mailNote = data.emailed
            ? ` Confirmation email sent from ${config.email || "frans@rztech.web.id"} to ${email}.`
            : " Logged in queue. Frans will reply within 24 hours.";
          showFormStatus("success", `Audit request received (Ref: ${data.id}).${mailNote}`);
          els.auditForm.reset();
          render();
        } catch (err) {
          showFormStatus(
            "error",
            `${err.message} You can also email ${config.email || "frans@rztech.web.id"} directly using the button on the right.`
          );
        } finally {
          if (els.submitAuditBtn) {
            els.submitAuditBtn.disabled = false;
            els.submitAuditBtn.textContent = "Send Free Audit Request";
          }
        }
      });
    }

    hydrateConfig();
    render();
  });
})(typeof window !== "undefined" ? window : globalThis);
