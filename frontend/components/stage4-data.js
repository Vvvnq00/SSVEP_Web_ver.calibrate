/**
 * components/stage4-data.js
 * ขั้นตอน 04 "ข้อมูลอาสาสมัคร"
 *   หน้า 1 (#dm-list-view)   : รายชื่อทุกคน + ไฟล์รวม + ดาวน์โหลดทุกคน
 *   หน้า 2 (#dm-detail-view) : รายละเอียดของคนที่คลิก (แก้ข้อมูลลงทะเบียน / ไฟล์ / ดาวน์โหลด / ลบ)
 * เนื้อหาสร้างโดย js/data-manager.js
 */
const Stage4Component = {
    render() {
        return `
        <section id="stage-4" class="stage-section hidden space-y-4">
            <div id="dm-list-view" class="space-y-4">
                <div class="clinical-card p-4 sm:p-5">
                    <div class="flex flex-wrap items-center justify-between gap-3">
                        <div class="flex items-center gap-3">
                            <div class="w-10 h-10 rounded-xl bg-[#edf7f7] border border-[#d9eded] text-[#087f8c] flex items-center justify-center shrink-0">
                                <svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 7v10c0 2 3.6 3 8 3s8-1 8-3V7M4 7c0 2 3.6 3 8 3s8-1 8-3M4 7c0-2 3.6-3 8-3s8 1 8 3m-16 5c0 2 3.6 3 8 3s8-1 8-3" />
                                </svg>
                            </div>
                            <div>
                                <div class="text-[11px] font-bold tracking-wider text-[#087f8c]">PARTICIPANT DATA</div>
                                <h2 class="text-lg font-bold text-[#14283f] leading-tight">ข้อมูลอาสาสมัครทั้งหมด</h2>
                            </div>
                        </div>
                        <div class="flex flex-wrap items-center gap-2">
                            <input id="dm-search" type="search" placeholder="ค้นหารหัส..." oninput="DataManager.renderList()"
                                class="px-3 py-2 rounded-xl border border-[#dfe7ed] bg-white text-sm font-mono w-40" />
                            <button type="button" onclick="DataManager.load()"
                                class="px-3 py-2 rounded-xl bg-white border border-[#d9eded] text-[#076875] text-sm font-bold hover:bg-[#edf7f7] cursor-pointer">↻ รีเฟรช</button>
                            <button type="button" onclick="DataManager.openTrash()" id="dm-trash-btn"
                                class="px-3 py-2 rounded-xl bg-white border border-slate-300 text-slate-700 text-sm font-bold hover:bg-slate-50 cursor-pointer">🗑 ถังขยะ</button>
                            <button type="button" onclick="DataManager.downloadAll()"
                                class="px-3.5 py-2 rounded-xl teal-gradient-btn text-sm font-bold cursor-pointer">↓ ดาวน์โหลดข้อมูลทุกคน (.zip)</button>
                        </div>
                    </div>
                    <div id="dm-shared" class="mt-3"></div>
                </div>
                <div id="dm-list" class="clinical-card p-0 overflow-hidden"></div>
            </div>
            <div id="dm-detail-view" class="hidden"></div>
        </section>`;
    }
};
