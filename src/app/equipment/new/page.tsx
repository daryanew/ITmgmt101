import type { Metadata } from "next";
import Link from "next/link";
import { EquipmentRegistrationForm } from "./equipment-registration-form";

export const metadata: Metadata = {
  title: "Добавить оборудование | IOSIS",
};

export default function NewEquipmentPage() {
  return (
    <main className="page-shell equipment-inventory-page equipment-registration-page" lang="ru">
      <header className="topbar equipment-topbar">
        <Link className="wordmark" href="/">
          IOSIS<span> / ОБОРУДОВАНИЕ</span>
        </Link>
        <Link className="equipment-inventory-link" href="/equipment">
          Вернуться к инвентарю
        </Link>
        <span className="equipment-demo-tag">ДЕМОНСТРАЦИЯ</span>
      </header>

      <section className="welcome compact equipment-inventory-heading">
        <div>
          <p className="eyebrow">УЧЁТ ОБОРУДОВАНИЯ</p>
          <h1>Добавить оборудование</h1>
          <p className="subheading">
            Заполните карточку. Пока подключена только проверка формы — запись не сохраняется.
          </p>
        </div>
      </section>

      <div className="equipment-registration-content">
        <EquipmentRegistrationForm />
      </div>

      <footer className="page-footer equipment-footer">
        ОПЕРАЦИОННЫЙ ЦЕНТР IOSIS <span>РЕГИСТРАЦИЯ ОБОРУДОВАНИЯ</span>
      </footer>
    </main>
  );
}
