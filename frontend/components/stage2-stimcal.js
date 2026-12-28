Stage2Tabs.register({
    id: "stimcal",
    label: "Stim Calibration",
    order: 0,

    mount() {
        const panel = document.getElementById("stim-calibration-panel");
        if (panel && panel.dataset.s2Tab !== "stimcal") panel.dataset.s2Tab = "stimcal";
    },

    onShow() {
        if (typeof StimCalibration !== "undefined") {
            if (!StimCalibration.isActive() && !state.isRunning) StimCalibration.setIdleRender();
            StimCalibration.renderPanel();
            StimCalibration.renderPreview();
        }
    }
});