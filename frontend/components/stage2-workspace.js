const Stage2Component = {
    render() {
        return `
        <section id="stage-2" class="stage-section hidden space-y-4">
            <!-- แถบสถานะอาสาสมัครและปุ่มจอที่ 2 -->
            <div class="clinical-card px-5 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3.5">
                <div class="flex flex-wrap items-center gap-3.5">
                    <div class="flex items-center gap-2.5">
                        <div class="w-8 h-8 rounded-xl bg-[#edf7f7] border border-[#d9eded] text-[#087f8c] flex items-center justify-center shrink-0">
                            <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                                    d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
                            </svg>
                        </div>
                        <div class="flex items-center gap-2 flex-wrap">
                            <span class="text-sm font-semibold text-slate-500">อาสาสมัคร</span>
                            <span id="disp-sub-id" class="font-mono font-bold text-sm text-[#076875] bg-[#edf7f7] border border-[#d9eded] px-2.5 py-0.5 rounded-lg">ยังไม่ระบุ</span>
                            <span id="disp-sub-meta" class="text-slate-600 text-sm hidden md:inline"></span>
                        </div>
                    </div>
                </div>

                <div class="flex flex-wrap items-center gap-2.5">
                    <button type="button" onclick="openExternalSubjectMonitor()"
                        class="teal-gradient-btn px-4 py-2 rounded-xl text-sm font-bold flex items-center gap-2">
                        <svg class="w-4 h-4 text-teal-100" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2"
                                d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                        </svg>
                        <span>เปิดหน้าจออาสาสมัคร (จอที่ 2)</span>
                    </button>
                </div>
            </div>

            <!-- STIM CALIBRATION (Personalized): แท็บย่อยแยก — เนื้อหาสร้างโดย js/stim-calibration.js -->
            <div id="stim-calibration-panel" data-s2-tab="stimcal" class="clinical-card p-4" data-open="true"></div>
        </section>`;
    }
};
