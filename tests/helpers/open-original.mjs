export async function openOriginal(page){
 await page.getByRole('button',{name:'本篇工具',exact:true}).click();
 await page.getByRole('dialog',{name:'本篇工具'}).getByRole('button',{name:'逐句原文',exact:true}).click();
}
