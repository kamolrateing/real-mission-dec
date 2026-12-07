

import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const openaiKey = Deno.env.get("OPENAI_API_KEY");

    if (!openaiKey) {
      throw new Error("ไม่พบ OPENAI_API_KEY");
    }

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return json({ error: "Unauthorized" }, 401);
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const adminClient = createClient(supabaseUrl, serviceKey);

    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser();

    if (authError || !user) {
      return json({ error: "กรุณาเข้าสู่ระบบใหม่" }, 401);
    }

    const body = await req.json();
    const proofId = body.proof_id;

    if (!proofId) {
      return json({ error: "ไม่พบ proof_id" }, 400);
    }

    // ผู้ใช้ตรวจได้เฉพาะหลักฐานของตัวเอง
    const { data: proof, error: proofError } = await adminClient
      .from("mission_proofs")
      .select("id, mission_id, member_id, image_url")
      .eq("id", proofId)
      .eq("member_id", user.id)
      .single();

    if (proofError || !proof) {
      return json({ error: "ไม่พบหลักฐานหรือไม่มีสิทธิ์" }, 404);
    }

    const { data: mission, error: missionError } = await adminClient
      .from("missions")
      .select("product_name")
      .eq("id", proof.mission_id)
      .single();

    if (missionError || !mission) {
      return json({ error: "ไม่พบข้อมูลภารกิจ" }, 404);
    }

    // รองรับ Storage path แบบ Private และ URL เดิม
    let imageUrl = proof.image_url;

    if (
      imageUrl &&
      !/^https?:\/\//i.test(imageUrl)
    ) {
      const { data: signed, error: signedError } =
        await adminClient.storage
          .from("mission-proofs")
          .createSignedUrl(imageUrl, 300);

      if (signedError || !signed?.signedUrl) {
        throw new Error("ไม่สามารถสร้างลิงก์รูปสำหรับตรวจสอบได้");
      }

      imageUrl = signed.signedUrl;
    }

    if (!imageUrl) {
      throw new Error("ไม่พบรูปหลักฐาน");
    }

    const aiResponse = await fetch(
      "https://api.openai.com/v1/responses",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${openaiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: "gpt-4.1-mini",
          input: [
            {
              role: "user",
              content: [
                {
                  type: "input_text",
                  text: `
ตรวจสอบภาพหลักฐานภารกิจของ REAL MISSION

ชื่อสินค้าหรือคลิปที่ต้องตรวจ:
${mission.product_name}

พิจารณาว่า:
1. ภาพเกี่ยวข้องกับสินค้าหรือภารกิจหรือไม่
2. มีหลักฐานที่อ่านหรือมองเห็นได้หรือไม่
3. ภาพน่าสงสัยว่าเป็นภาพซ้ำหรือไม่
4. ให้ค่าความมั่นใจระหว่าง 0 ถึง 1

ตอบเป็น JSON เท่านั้น:
{
  "product_match": true,
  "name_match": true,
  "readable": true,
  "duplicate_suspected": false,
  "confidence": 0.95,
  "reason": "เหตุผลสั้น ๆ"
}

ห้ามอนุมัติสมาชิกแทนแอดมิน
`,
                },
                {
                  type: "input_image",
                  image_url: imageUrl,
                },
              ],
            },
          ],
        }),
      },
    );

    if (!aiResponse.ok) {
      const detail = await aiResponse.text();
      throw new Error("AI ตรวจสอบไม่สำเร็จ: " + detail);
    }

    const aiData = await aiResponse.json();

    const outputText =
      aiData.output
        ?.flatMap((item: any) => item.content || [])
        ?.find((item: any) => item.type === "output_text")
        ?.text;

    if (!outputText) {
      throw new Error("AI ไม่ส่งผลการตรวจสอบกลับมา");
    }

    const result = JSON.parse(
      outputText.replace(/```json|```/g, "").trim()
    );

    const confidence = Number(result.confidence || 0);
    const productMatch = result.product_match === true;
    const nameMatch = result.name_match === true;
    const readable = result.readable === true;
    const duplicate = result.duplicate_suspected === true;

    let aiStatus = "admin_review";

    if (
      productMatch &&
      nameMatch &&
      readable &&
      !duplicate &&
      confidence >= 0.85
    ) {
      aiStatus = "ai_passed";
    } else if (
      (!productMatch || !nameMatch) &&
      confidence >= 0.90
    ) {
      aiStatus = "rejected";
    }

    // AI เปลี่ยนเฉพาะผลตรวจ AI
    // ไม่เปลี่ยน status การอนุมัติของสมาชิก
    const { error: updateError } = await adminClient
      .from("mission_proofs")
      .update({
        ai_status: aiStatus,
        ai_result: result,
        ai_reason: result.reason || "",
        ai_product_match: productMatch,
        ai_name_match: nameMatch,
        ai_confidence: confidence,
        ai_checked_at: new Date().toISOString(),
      })
      .eq("id", proof.id)
      .eq("member_id", user.id);

    if (updateError) throw updateError;

    return json({
      success: true,
      ai_status: aiStatus,
      confidence,
      reason: result.reason || "",
      message: "ตรวจสอบหลักฐานแล้ว รอการพิจารณาจากแอดมิน",
    });
  } catch (error) {
    console.error(error);
    return json(
      {
        error:
          error instanceof Error
            ? error.message
            : "เกิดข้อผิดพลาดในการตรวจสอบ",
      },
      500
    );
  }
});
