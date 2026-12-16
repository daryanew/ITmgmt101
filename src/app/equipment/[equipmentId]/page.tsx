import type { Metadata } from "next";
import Image from "next/image";
import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import QRCode from "qrcode";
import { PrintButton } from "./print-button";
import {
  EQUIPMENT_CATEGORY_LABELS,
  EQUIPMENT_CONDITION_LABELS,
  EQUIPMENT_STATUS_LABELS,
  getDemoEquipment,
} from "@/lib/equipment/demo-equipment";

export const dynamic = "force-dynamic";

type PageProps = { params: Promise<{ equipmentId: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { equipmentId } = await params;
  const equipment = getDemoEquipment(equipmentId);

  return {
    title: equipment ? `Паспорт оборудования | ${equipment.id} | IOSIS` : "Паспорт оборудования | IOSIS",
    description: "Демонстрационный цифровой паспорт оборудования IOSIS.",
  };
}

export default async function EquipmentPassportPage({ params }: PageProps) {
  const { equipmentId } = await params;
  const equipment = getDemoEquipment(equipmentId);
  if (!equipment) notFound();

  const requestHeaders = await headers();
  const host = (requestHeaders.get("x-forwarded-host") ?? requestHeaders.get("host"))
    ?.split(",")[0]
    .trim();
  if (!host) throw new Error("Unable to determine the host for the equipment passport QR code.");

  const protocol = (requestHeaders.get("x-forwarded-proto") ?? "http").split(",")[0].trim();
  if (protocol !== "http" && protocol !== "https") {
    throw new Error("Unsupported protocol for the equipment passport QR code.");
  }

  const passportUrl = new URL(`/equipment/${encodeURIComponent(equipment.id)}`, `${protocol}://${host}`).toString();
  const qrCode = await QRCode.toDataURL(passportUrl, {
    errorCorrectionLevel: "H",
    margin: 2,
    width: 224,
  });

  return (
    <main className="page-shell equipment-page" lang="ru">
      <header className="topbar equipment-topbar">
        <Link className="wordmark" href="/">
          IOSIS<span> / ОБОРУДОВАНИЕ</span>
        </Link>
        <Link className="equipment-inventory-link" href="/equipment">
          Инвентарь
        </Link>
        <span className="equipment-demo-tag">ДЕМОНСТРАЦИЯ</span>
      </header>

      <section className="welcome compact profile-head equipment-heading">
        <div>
          <p className="eyebrow">ПАСПОРТ ОБОРУДОВАНИЯ</p>
          <h1>{equipment.name}</h1>
          <p className="subheading">Карточка оборудования для университетской демонстрации.</p>
        </div>
        <PrintButton />
      </section>

      <div className="equipment-layout">
        <section className="workspace-panel equipment-details" aria-labelledby="equipment-details-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">ОБОРУДОВАНИЕ</p>
              <h2 id="equipment-details-heading">Основные сведения</h2>
            </div>
            <span className="status-pill equipment-status">{EQUIPMENT_STATUS_LABELS[equipment.status]}</span>
          </div>

          <dl className="equipment-fields">
            <div>
              <dt>Инвентарный номер</dt>
              <dd>{equipment.id}</dd>
            </div>
            <div>
              <dt>Категория</dt>
              <dd>{EQUIPMENT_CATEGORY_LABELS[equipment.category]}</dd>
            </div>
            <div>
              <dt>Состояние</dt>
              <dd>{EQUIPMENT_CONDITION_LABELS[equipment.condition]}</dd>
            </div>
            <div>
              <dt>Текущий держатель</dt>
              <dd>{equipment.currentHolderName ?? "Не назначен"}</dd>
            </div>
            <div>
              <dt>Текущее местоположение</dt>
              <dd>{equipment.currentLocationName ?? "Не указано"}</dd>
            </div>
          </dl>
        </section>

        <section className="workspace-panel equipment-qr-panel" aria-labelledby="equipment-qr-heading">
          <div className="section-heading">
            <div>
              <p className="eyebrow">БЫСТРЫЙ ДОСТУП</p>
              <h2 id="equipment-qr-heading">QR-код паспорта</h2>
            </div>
          </div>

          <div className="equipment-print-label">
            <Image
              alt={`QR-код паспорта оборудования ${equipment.id}`}
              className="equipment-qr-image"
              height={224}
              src={qrCode}
              unoptimized
              width={224}
            />
            <div className="equipment-label-copy">
              <strong>{equipment.name}</strong>
              <span>Инвентарный номер: {equipment.id}</span>
              <span>Отсканируйте, чтобы открыть паспорт</span>
            </div>
          </div>

          <p className="equipment-qr-hint">
            Откройте камеру телефона и наведите её на код, чтобы перейти к этому паспорту.
          </p>
        </section>
      </div>

      <footer className="page-footer equipment-footer">
        ОПЕРАЦИОННЫЙ ЦЕНТР IOSIS <span>ДЕМОНСТРАЦИОННАЯ ЗАПИСЬ</span>
      </footer>
    </main>
  );
}
